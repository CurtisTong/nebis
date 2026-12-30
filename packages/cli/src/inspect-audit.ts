/**
 * nebis audit: stale merged items and rollback checks.
 */
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { inspectAll, verificationBadge } from './adapters.js'
import { applyGc } from './gc.js'
import { chineseText } from './locale.js'
import { MAX_CLAIM_CHARS, MAX_MEMORY_ENTRIES, MEMORY_SKILL, generateMemorySkill, memorySkillText, selectTargets, targetRoot, teamDanglingLinks } from './export.js'
import { isLearnable } from './record.js'
import { activeMemory, confidenceOf, isFixture, lifecycleOf, lifecycleSummary } from './lifecycle.js'
import { defaultWriteScope, discoverProjectRoot, resolveConfig, resolutionOrder } from './scope.js'
import { loadTeam } from './team.js'
import { ValidationError, assertSkillFrontmatter } from './validate.js'
import { MACHINE_LOCAL_ENTRIES, StoreRecoveryError, acquireStoreLock, appendLedger, assertNoPendingStoreTx, batchAge, layout, listProposals, listSkills, orphanSkillDirs, memoryHash, droppedTurns, readBatch, readCounter, readMemory, readQueue, readSkill, readQueueSince, skillDir, showVersion, readReplayRun, readUsage, retireMemory, rollbackMemoryProposal, summarizeBatch, writeSkill } from './store.js'
import { preflightTeamHostExport } from './skill-admission.js'
import { conflictMarker, exists, oneLine, today, readJsonl, resolveOnPath } from './util.js'
import { EXIT_CODES, KERNEL_ROOT, VERSION, die, finish, loadConfig, resolvedScope } from './cli-core.js'
import { configErrors, configValueWarnings, mergedLiveState, observedSessions, pendingInOtherScopes, rollbackMergedProposal, skillDescriptionSources, skillDescriptionUsage } from './views.js'
import { memoryHistory } from './govern-memory.js'
import { policyHistory } from './govern-policy.js'
import { evidenceDigestOf, proposalDigestOf, resolveEvidence } from './evidence-chain.js'

import { KERNEL_PATH_WARNING, KERNEL_PATH_ADVICE, MAX_SKILL_BYTES, skillFileIssues, duplicateMemoryIds, PROBLEM_GROUPS, summarizeProblems, mergeConflictFiles, ignoreDrift, ignoredInGit } from './inspect-shared.js'
import { statusTextZh } from './inspect-text.js'
import type { CliFlags } from './types.js'
import type { MemoryRecord, UsageRecord } from './store-memory.js'
import type { LedgerRecordInput } from './ledger.js'
import type { StoredProposal } from './store.js'

interface MemoryReadHistory {
  (id: string, applied: number | null): { via: boolean; unknown: boolean }
}

interface AuditRow {
  id: string
  scope?: string
  target?: string
  appliedAt: unknown
  ageDays: number | null
  used: boolean | null
  usedViaMemorySkill: boolean | null
  usageTruncated: boolean
  forced: boolean
  overrode: unknown
  ageUnknown: boolean
  usageUnknown: boolean
  superseded?: boolean
  liveState?: string
  lifecycle?: string
  confidence?: number
  basis?: unknown
  stale: boolean
  source?: string
  claim?: string
  rolledBack?: boolean
  retired?: boolean
  rollbackError?: string
  [key: string]: unknown
}

interface MemoryGovernanceRow {
  id: string
  ids: string[]
  action: string
  at: string
  reason?: string
  newId?: string | null
  canRestore: boolean
  restoredAt?: string | null
  restoreReason?: string | null
  reasonCodes?: unknown
  context?: unknown
}

interface PolicyGovernanceRow {
  id: string
  action: string
  at: string
  reason?: string
  reasonCodes?: unknown
  context?: unknown
}

/** Structured result of the automatic host export after `audit --rollback`. */
interface AuditHostExport {
  refused: boolean
  reason: string | null
  blockingReasons: string[]
  code: string | null
  error?: string
  ledgerError?: string
}

interface AuditReport {
  windowDays: number
  rows: AuditRow[]
  unreadable: Array<{ file: string; message: string }>
  usageUnreadable: Array<{ file: string; message: string; detail: string }>
  usageRetentionDays: number
  usageTruncated: string[]
  governance: { memory: MemoryGovernanceRow[]; policies: PolicyGovernanceRow[] }
  memorySkillRefreshed: boolean | null
  hostExport: AuditHostExport | null
  usageProblems: Array<{ file: string; message: string }>
  brokenProposals: Array<{ file: string; bucket?: string; message: string }>
  proposalIntegrity: {
    checked: number
    ok: number
    mismatched: string[]
    legacy: string[]
    evidenceMismatched: string[]
  }
}

interface BuildAuditOptions {
  now?: number
  home?: string
  rollback?: boolean
  reason?: string
}

/**
 * What the loop has actually produced, from the store's own records.
 *
 * Everything here is local: the queue, the usage log, the ledger, the proposal
 * buckets and the replay runs. That is the honest scope of a tool with no
 * daemon and no server — "team analytics" beyond this belongs to whatever
 * aggregates several machines, and this command is the shape such a thing would
 * collect.
 *
 * Every number states its window, because the files it reads are pruned: a count
 * of 3 reads is three in the retained window, not three ever.
 */
function memoryReadHistory(scope: string, cwd: string, usage: UsageRecord[]): MemoryReadHistory {
  const reads = new Map<string, number>()
  for (const row of usage) {
    if (row?.kind !== 'skill' || row.name !== MEMORY_SKILL) continue
    const at = Date.parse(row.ts)
    if (Number.isFinite(at)) reads.set(row.version as string, Math.max(reads.get(row.version as string) ?? -Infinity, at))
  }
  const versions = new Map<string, string[]>()
  if (reads.size) {
    try {
      for (const row of readJsonl<LedgerRecordInput>(layout(scope, { cwd }).ledger)) {
        if (row?.event === 'skill:write' && row.skill === MEMORY_SKILL && row.reason === 'memory-export' &&
            typeof row.after === 'string' && reads.has(row.after) && Array.isArray(row.memoryIds) &&
            row.memoryIds.every((id) => typeof id === 'string')) versions.set(row.after, row.memoryIds as string[])
      }
    } catch { /* 无法核实旧版成员时，不据此标记已读或自动退役。 */ }
  }
  const latest = new Map<string, number>()
  let unknown = -Infinity
  for (const [version, at] of reads) {
    const ids = versions.get(version)
    if (!ids) unknown = Math.max(unknown, at)
    else for (const id of ids) latest.set(id, Math.max(latest.get(id) ?? -Infinity, at))
  }
  return (id: string, applied: number | null) => ({
    via: latest.has(id) && (applied === null || latest.get(id)! >= applied),
    unknown: unknown > -Infinity && (applied === null || unknown >= applied),
  })
}

export function buildAuditReport(scope: string, cwd: string, { now = Date.now(), home = os.homedir(), rollback = false, reason }: BuildAuditOptions = {}): AuditReport {
  const config = loadConfig(cwd)
  const configured = Number(config.AUTO_MERGE_ROLLBACK_DAYS)
  const windowDays = Number.isFinite(configured) && configured > 0 ? configured : 7
  const usageProblems: Array<{ file: string; message: string }> = []
  const usage = readUsage(scope, { cwd, home, onError: (err) => usageProblems.push(err) })
  // `gc` prunes the usage log by `USAGE_RETENTION_DAYS`. A read older than that
  // horizon has no surviving record, so "not used" stops being evidence and
  // becomes an absence — the same distinction as an unreadable log, one row at a
  // time. Without this, pruning turned a read item into a stale one and
  // `--rollback` would retire it as never read.
  const usageRetentionDays = Number(loadConfig(cwd).USAGE_RETENTION_DAYS) > 0
    ? Number(loadConfig(cwd).USAGE_RETENTION_DAYS)
    : 180
  const usageHorizon = now - usageRetentionDays * 86400000
  const olderThanUsageHorizon = (stamp: unknown) => {
    const when = Date.parse((stamp ?? '') as string)
    return Number.isFinite(when) && when < usageHorizon
  }
  const brokenProposals: Array<{ file: string; bucket?: string; message: string }> = []
  const mergedProposals: StoredProposal[] = listProposals(scope, 'merged', {
    cwd,
    onError: (err: { file: string; bucket?: string; message: string }) => brokenProposals.push(err),
  })
  // Ids only: the audit asks whether the claim a proposal created is still the
  // live one, and a map keeps that lookup from being a scan per row.
  const memoryById = new Map<string, MemoryRecord>(
    readMemory(scope, { cwd, home, onError: () => {} })
      .filter((entry) => entry && typeof entry.id === 'string')
      .map((entry): [string, MemoryRecord] => [entry.id, entry]),
  )
  const memoryRead = memoryReadHistory(scope, cwd, usage)
  // The last `proposal*` ledger row for each id carries the digest the kernel
  // recorded when the decision was made. Older rows predate the field: they are
  // `legacy`, not a mismatch, so an upgrade never turns history red.
  const proposalLedger = new Map<string, { proposalDigest?: string; evidenceDigest?: string; event?: string }>()
  try {
    for (const row of readJsonl<Record<string, unknown>>(layout(scope, { cwd }).ledger)) {
      if (!row || typeof row.id !== 'string' || typeof row.event !== 'string' || !row.event.startsWith('proposal')) continue
      const current = proposalLedger.get(row.id) ?? {}
      if (typeof row.proposalDigest === 'string') current.proposalDigest = row.proposalDigest
      if (typeof row.evidenceDigest === 'string') current.evidenceDigest = row.evidenceDigest
      current.event = row.event
      proposalLedger.set(row.id, current)
    }
  } catch {
    /* an unreadable ledger leaves every proposal legacy rather than accusing it */
  }
  const observed = observedSessions(scope, cwd)
  const rows: AuditRow[] = mergedProposals.map((proposal) => {
    // `appliedAt` must be a string: `Date.parse(12345)` coerces the number and
    // happily returns a date ~1000 years away, which reported an age of
    // -3,768,602 days instead of admitting it could not read the timestamp.
    const applied =
      typeof proposal.appliedAt === 'string' ? Date.parse(proposal.appliedAt) : Number.NaN
    const ageDays = Number.isFinite(applied) ? (now - applied) / 86400000 : null
    // A read only counts if it happened after the merge. Reading the previous
    // body and then replacing it used to satisfy `used`, so a change nobody
    // had read since it landed was reported as in use — the audit hiding
    // exactly the stale item it exists to find.
    const appliedMs = Number.isFinite(applied) ? applied : null
    // A merged skill body can be replaced out of band. After that the name is the
    // same but the artifact is not, so a later read says nothing about this merge
    // — and neither does its absence, because there is nothing left to roll back.
    // `superseded` is that state; `used`/`stale` are claims about a live body.
    // Three states, not two: what this merge produced can still be live, can have
    // been replaced (an edit for a skill, a later amend for a memory claim), or
    // can be gone entirely. The last two both mean the merge is history rather
    // than a candidate for retirement — auditing a superseded claim as "nobody
    // read it" asks for a rollback of the very change that replaced it.
    const liveState = mergedLiveState(scope, proposal, { cwd, memory: memoryById })
    // A merged proposal file can be rewritten by hand; the ledger digest is the
    // copy the kernel recorded at accept time. A mismatch is a finding, not a
    // warning that can be skipped.
    const ledgerDigest = proposalLedger.get(proposal.id)?.proposalDigest ?? null
    const computedDigest = proposalDigestOf(proposal as unknown as Record<string, unknown>)
    const digestState = ledgerDigest === null ? 'legacy' : ledgerDigest === computedDigest ? 'ok' : 'mismatch'
    const snapshotDigest = Array.isArray(proposal.evidenceSnapshot)
      ? evidenceDigestOf(proposal.evidenceSnapshot as never)
      : null
    const liveEvidenceResolutions = resolveEvidence(
      proposal as unknown as Record<string, unknown>,
      observed,
      { proposalScope: scope, cwd },
    )
    const liveRecordTampered = liveEvidenceResolutions.some(
      (entry) =>
        entry.reason === 'record-digest-mismatch' ||
        entry.reason === 'auth-invalid' ||
        entry.reason === 'auth-unsigned' ||
        entry.reason === 'auth-unverifiable',
    )
    const evidenceDigestState = snapshotDigest === null
      ? 'legacy'
      : liveRecordTampered
        ? 'mismatch'
        : typeof proposal.evidenceDigest === 'string' && proposal.evidenceDigest === snapshotDigest
          ? 'ok'
          : 'mismatch'
    // What a reviewer cannot get from `used`/`stale`: how strong the evidence is
    // (computed, never typed in) and whether the claim still applies.
    const memoryRow =
      proposal.scope === 'memory' && typeof proposal.memoryId === 'string'
        ? memoryById.get(proposal.memoryId) ?? null
        : null
    const superseded = liveState !== 'live'
    const used = usage.some((record) => {
      const matches =
        (record.kind === 'proposal' && record.name === proposal.id) ||
        (proposal.scope === 'skill' && record.kind === 'skill' && record.name === proposal.target) ||
        (proposal.scope === 'memory' && record.kind === 'memory' && record.name === proposal.memoryId)
      if (!matches) return false
      if (appliedMs === null) return true
      const when = Date.parse(record.ts)
      return Number.isFinite(when) && when >= appliedMs
    })
    const history = memoryRow && memoryRead(proposal.memoryId as string, appliedMs)
    const usedViaMemorySkill = history?.via ?? false
    const read = used || usedViaMemorySkill
    const usageUnknown = usageProblems.length > 0 || (!read && history?.unknown === true)
    return {
      id: proposal.id,
      scope: proposal.scope,
      target: proposal.target,
      appliedAt: proposal.appliedAt ?? null,
      ageDays,
      // `null` when the merged body is gone: a read of the replacement says
      // nothing about this merge, so neither `true` nor `false` is honest.
      used: superseded ? null : used,
      // Same `null` rule: a superseded claim is not on the rendered file any
      // more, so a read of it says nothing about this merge either.
      usedViaMemorySkill: superseded ? null : usedViaMemorySkill,
      // Their absence past the retention horizon says nothing.
      usageTruncated: !read && olderThanUsageHorizon(proposal.appliedAt),
      // A forced merge is the one a reviewer should revisit: it went in
      // against a rule, not on its own evidence.
      forced: Boolean(proposal.forced),
      overrode: proposal.overrode ?? [],
      // No readable timestamp means the age is unknown, not zero: an item that
      // could never go stale would be permanently exempt from the T+7 audit.
      ageUnknown: ageDays === null,
      // With an unreadable usage log, "not used" is unproven: never call an
      // item stale on missing evidence.
      usageUnknown,
      // The merged body is gone: the row is history, not a candidate for
      // retirement, and its `used` flag cannot be trusted either way.
      superseded,
      // Which of the two superseded states, so a reader can tell a hand edit from
      // a deletion without opening the store.
      liveState,
      proposalDigest: digestState,
      evidenceDigest: evidenceDigestState,
      ...(digestState === 'mismatch'
        ? { proposalDigestMismatch: true, ledgerProposalDigest: ledgerDigest, computedProposalDigest: computedDigest }
        : {}),
      ...(memoryRow
        ? { lifecycle: lifecycleOf(memoryRow), ...confidenceOf(memoryRow) }
        : {}),
      stale:
        // An expired claim is stale by its own statement, whatever its age: the
        // window asks "has this had time to prove itself", and a rule past its
        // `validUntil` has answered that question already.
        (memoryRow !== null && lifecycleOf(memoryRow) === 'expired') ||
        // Explicit rather than relying on `!null`: a superseded row is history.
        (!superseded &&
          !usageUnknown &&
          !(!read && olderThanUsageHorizon(proposal.appliedAt)) &&
          ageDays !== null &&
          ageDays >= windowDays &&
          !read),
    }
  })
  // Memory claims that no merged proposal accounts for — promoted ones, and
  // entries written into the store directly. `usage memory <id>` has always been
  // recorded for them and nothing ever read it, so a rule that reached every
  // agent on the machine was exempt from the audit that exists to prune unread
  // rules. They cannot be rolled back (there is no proposal), but they can be
  // retired, and `retireMemory` keeps its own hash fence.
  const covered = new Set(mergedProposals.map((proposal) => proposal.memoryId).filter(Boolean))
  const memoryProblems: Array<{ file: string; message: string }> = []
  const standalone: AuditRow[] = readMemory(scope, { cwd, home, onError: (err) => memoryProblems.push(err) })
    .filter((entry) => entry && entry.status === 'merged' && typeof entry.id === 'string')
    .filter((entry) => !covered.has(entry.id))
    .map((entry) => {
      const merged = Date.parse(entry.ts)
      const appliedMs = Number.isFinite(merged) ? merged : null
      const used = usage.some((record) => {
        if (record.kind !== 'memory' || record.name !== entry.id) return false
        if (appliedMs === null) return true
        const when = Date.parse(record.ts)
        return Number.isFinite(when) && when >= appliedMs
      })
      const ageDays = appliedMs === null ? null : (now - appliedMs) / 86400000
      const history = memoryRead(entry.id, appliedMs)
      const read = used || history.via
      const usageUnknown = usageProblems.length > 0 || memoryProblems.length > 0 || (!read && history.unknown)
      return {
        id: entry.id,
        source: 'memory',
        scope: 'memory',
        target: entry.id,
        lifecycle: lifecycleOf(entry),
        ...confidenceOf(entry),
        claim: typeof entry.claim === 'string' ? entry.claim : '',
        appliedAt: entry.ts ?? null,
        ageDays,
        used,
        forced: false,
        overrode: [],
        ageUnknown: ageDays === null,
        usedViaMemorySkill: history.via,
        usageUnknown,
        usageTruncated: !read && olderThanUsageHorizon(entry.ts),
        stale:
          lifecycleOf(entry) === 'expired' ||
          (!usageUnknown && !olderThanUsageHorizon(entry.ts) && ageDays !== null && ageDays >= windowDays && !read),
      }
    })
  rows.push(...standalone)

  let memorySkillRefreshed: boolean | null = null
  let hostExport: AuditHostExport | null = null
  if (rollback) {
    const release = acquireStoreLock(scope, { cwd })
    try {
      try {
        assertNoPendingStoreTx(scope, { cwd, home })
      } catch (err) {
        if (err instanceof StoreRecoveryError) die(err.message, 3)
        throw err
      }
      const rollbackReason = typeof reason === 'string' && reason.trim() ? oneLine(reason, 200) : 'audit:t+7'
      for (const row of rows) {
        if (!row.stale) continue
        if (row.source === 'memory') {
          const entry = readMemory(scope, { cwd, home }).find((item) => item?.id === row.id)
          if (!entry) {
            row.retired = false
            row.rollbackError = `memory entry disappeared: ${row.id}`
            continue
          }
          const result = retireMemory(
            scope,
            { id: `audit:t+7:${row.id}`, memoryId: row.id, baseHash: memoryHash(entry) },
            { cwd, home, reason: rollbackReason },
          )
          row.retired = !result?.error
          if (result?.error) row.rollbackError = result.error
          continue
        }
        const result = rollbackMergedProposal(scope, row.id, cwd, rollbackReason)
        row.rolledBack = result.ok
        if (!result.ok) row.rollbackError = result.error
      }
      // Same rule as `proposal rollback`: a claim the audit just retired is still
      // rendered into `nebis-memory` until the file is rebuilt, and the audit's
      // job is to take unread rules out of the agent's context. Rebuilding once
      // after the loop keeps this a single write instead of one per item.
      if (
        rows.some((row) => row.stale && (row.rolledBack || row.retired)) &&
        readSkill(scope, MEMORY_SKILL, { cwd, home }) !== null
      ) {
        let preflight: ReturnType<typeof preflightTeamHostExport> | null = null
        try {
          preflight = preflightTeamHostExport({
            config: loadConfig(cwd, home),
            scope,
            cwd,
            home,
            source: 'auto-export',
          })
        } catch (err) {
          // Never silently turn a failed preflight into "nothing to do".
          memorySkillRefreshed = null
          hostExport = {
            refused: false,
            reason: null,
            blockingReasons: [],
            code: null,
            error: (err as Error).message,
          }
        }
        if (preflight) {
          if (preflight.applicable && !preflight.blocking.ok) {
            let ledgerError: string | undefined
            try {
              appendLedger(scope, preflight.ledgerRecord!, { cwd, home })
            } catch (err) {
              ledgerError = (err as Error).message
            }
            memorySkillRefreshed = false
            hostExport = {
              refused: true,
              reason: 'team-admission-refused',
              blockingReasons: [...preflight.blocking.blockingReasons],
              code: 'ERR_SKILL_ADMISSION',
              ...(ledgerError ? { ledgerError } : {}),
            }
          } else {
            const rebuilt = generateMemorySkill(scope, { cwd, home })
            let ledgerError: string | undefined
            if (preflight.applicable) {
              try {
                appendLedger(scope, preflight.ledgerRecord!, { cwd, home })
              } catch (err) {
                ledgerError = (err as Error).message
              }
            }
            memorySkillRefreshed = rebuilt?.error ? null : Boolean(rebuilt?.written || rebuilt?.removed)
            hostExport = {
              refused: false,
              reason: null,
              blockingReasons: [],
              code: null,
              ...(rebuilt?.error ? { error: rebuilt.error } : {}),
              ...(ledgerError ? { ledgerError } : {}),
            }
          }
        }
      }
    } finally {
      release()
    }
  }

  const governance: { memory: MemoryGovernanceRow[]; policies: PolicyGovernanceRow[] } = { memory: [], policies: [] }
  try {
    governance.memory = memoryHistory(scope, cwd).map(({ id, ids, action, at, reason, newId, canRestore, restoredAt, restoreReason, reasonCodes, context }: MemoryGovernanceRow) => ({
      id, ids, action, at, reason, newId, canRestore, restoredAt, restoreReason,
      ...(reasonCodes === undefined ? {} : { reasonCodes }),
      ...(context === undefined ? {} : { context }),
    }))
  } catch { /* unreadable governance history stays empty; the main audit rows are still reported */ }
  try {
    governance.policies = policyHistory(scope, cwd).map(({ id, action, at, reason, reasonCodes, context }: PolicyGovernanceRow) => ({
      id, action, at, reason,
      ...(reasonCodes === undefined ? {} : { reasonCodes }),
      ...(context === undefined ? {} : { context }),
    }))
  } catch { /* policy history is auxiliary; do not fail the T+7 audit */ }
  return {
    windowDays,
    rows,
    unreadable: brokenProposals.map((err) => ({ file: err.file, message: err.message })),
    usageUnreadable: usageProblems.map((err) => ({
      file: err.file,
      message: err.message,
      detail: 'could not be read, so nothing is reported stale',
    })),
    usageRetentionDays,
    usageTruncated: rows.filter((row) => row.usageTruncated).map((row) => row.id),
    governance,
    memorySkillRefreshed,
    hostExport,
    usageProblems,
    brokenProposals,
    proposalIntegrity: {
      checked: rows.filter((row) => row.proposalDigest === 'ok' || row.proposalDigest === 'mismatch').length,
      ok: rows.filter((row) => row.proposalDigest === 'ok').length,
      mismatched: rows.filter((row) => row.proposalDigest === 'mismatch').map((row) => row.id),
      legacy: rows.filter((row) => row.proposalDigest === 'legacy').map((row) => row.id),
      evidenceMismatched: rows.filter((row) => row.evidenceDigest === 'mismatch').map((row) => row.id),
    },
  }
}

export function cmdAudit(flags: CliFlags, cwd: string): void {
  const scope = resolvedScope(flags, cwd)
  const reason = typeof flags.reason === 'string' && flags.reason.trim() ? oneLine(flags.reason, 200) : undefined
  const report = buildAuditReport(scope, cwd, { rollback: !!flags.rollback, reason })
  const { windowDays, rows, governance, memorySkillRefreshed, hostExport, usageProblems, brokenProposals, usageRetentionDays, proposalIntegrity } = report
  const forced = rows.filter((row) => row.forced)
  const undated = rows.filter((row) => row.ageUnknown)
  const text = [
    `T+${windowDays} audit (${rows.filter((row) => row.stale).length} stale, ${forced.length} forced${undated.length > 0 ? `, ${undated.length} undated` : ''})`,
    ...(memorySkillRefreshed === null || !rows.some((row) => row.rolledBack || row.retired)
      ? []
      : [
          hostExport?.refused
            ? `  nebis-memory refresh refused — team admission gate (${hostExport.blockingReasons.join(', ') || 'unknown'})`
            : memorySkillRefreshed
              ? '  nebis-memory rebuilt from what is still active'
              : '  nebis-memory is already current',
        ]),
    ...(hostExport?.error ? [`  WARNING — host export failed: ${oneLine(hostExport.error)}`] : []),
    ...(hostExport?.ledgerError ? [`  WARNING — admission ledger could not be written: ${oneLine(hostExport.ledgerError)}`] : []),
    ...rows.map(
      (row) =>
        `  ${row.id}  ${row.scope}/${row.target}  age=${row.ageDays === null ? 'unknown' : `${row.ageDays.toFixed(1)}d`}  used=${row.used === null ? 'unknown' : row.used}${row.usedViaMemorySkill ? ' (via nebis-memory)' : row.usageUnknown ? ' (incomplete usage history)' : ''}${row.forced ? `  FORCED(${oneLine(((row.overrode ?? []) as unknown[]).join('+')) || 'unspecified'})` : ''}${row.superseded ? `  SUPERSEDED(the merged ${row.scope === 'memory' ? 'claim' : 'body'} is ${row.liveState === 'missing' ? 'gone' : 'replaced'}; use=unknown)` : ''}${row.lifecycle === 'expired' ? '  EXPIRED' : ''}${row.stale ? '  STALE' : ''}${row.rolledBack ? '  ROLLED BACK' : ''}${row.retired ? '  RETIRED' : ''}${row.rollbackError ? `  ERROR: ${oneLine(row.rollbackError)}` : ''}` +
        // A memory row is identified only by its hash; the claim is what the
        // reviewer actually needs to decide whether it still earns its place.
        (row.source === 'memory' && row.claim ? `  "${row.claim.slice(0, 70)}${row.claim.length > 70 ? '…' : ''}"` : ''),
    ),
    flags.rollback && rows.every((row) => !row.stale) ? 'nothing stale to roll back' : '',
    ...(rows.some((row) => row.usageTruncated)
      ? [
          '',
          `note — ${rows.filter((row) => row.usageTruncated).length} item(s) are older than USAGE_RETENTION_DAYS ` +
            `(${usageRetentionDays}d); a read that old has no surviving record, so they are not reported stale`,
        ]
      : []),
    ...(usageProblems.length > 0
      ? [
          '',
          `WARNING — the usage log could not be read, so nothing is reported stale:`,
          ...usageProblems.map((err) => `  ${err.file}  (${err.message})`),
        ]
      : []),
    ...(brokenProposals.length > 0
      ? [
          '',
          `WARNING — ${brokenProposals.length} merged proposal file(s) could not be read and are not audited:`,
          ...brokenProposals.map((err) => `  ${err.file}  (${err.message})`),
        ]
      : []),
    ...(proposalIntegrity.mismatched.length > 0
      ? [
          '',
          `WARNING — ${proposalIntegrity.mismatched.length} merged proposal file(s) no longer match the digest recorded in the ledger:`,
          ...proposalIntegrity.mismatched.map((id) => `  ${id}`),
        ]
      : []),
    ...(proposalIntegrity.evidenceMismatched.length > 0
      ? [
          '',
          `WARNING — ${proposalIntegrity.evidenceMismatched.length} merged proposal(s) have an evidence snapshot that does not match their evidenceDigest:`,
          ...proposalIntegrity.evidenceMismatched.map((id) => `  ${id}`),
        ]
      : []),
  ]
    .filter(Boolean)
    .join('\n')
  const governanceLines = [
    ...(governance.memory.length > 0 || governance.policies.length > 0 ? ['', 'governance history:'] : []),
    ...governance.memory.map((row) => `  ${row.action} ${row.id}${row.reasonCodes ? ` reasonCodes=${(row.reasonCodes as string[]).join(',')}` : ''}${row.canRestore ? ' (restorable)' : ''}`),
    ...governance.policies.map((row) => `  ${row.action} ${row.id}${row.reasonCodes ? ` reasonCodes=${(row.reasonCodes as string[]).join(',')}` : ''}`),
  ]
  const rollbackFailures = flags.rollback ? rows.filter((row) => row?.rollbackError) : []
  const rollbackError = rollbackFailures.length > 0
    ? `rollback failed for ${rollbackFailures.length} item(s): ` +
      rollbackFailures.map((row) => `${row.id}: ${oneLine(row.rollbackError)}`).join('; ')
    : null
  const hostExportError = hostExport?.error ?? hostExport?.ledgerError ?? null
  finish(
    {
      windowDays,
      rows,
      unreadable: report.unreadable,
      usageUnreadable: report.usageUnreadable,
      usageRetentionDays,
      usageTruncated: report.usageTruncated,
      governance,
      proposalIntegrity,
      memorySkillRefreshed,
      hostExport,
    },
    flags.json,
    [text, ...governanceLines].filter(Boolean).join('\n'),
    {
      code: rollbackFailures.length > 0 || proposalIntegrity.mismatched.length > 0 || hostExportError !== null
        ? EXIT_CODES.PARTIAL
        : EXIT_CODES.OK,
      error: rollbackError ?? hostExportError ?? (proposalIntegrity.mismatched.length > 0
        ? `proposal digest mismatch: ${proposalIntegrity.mismatched.join(', ')}`
        : null),
    },
  )
}
