/**
 * Shared proposal transaction recovery handlers.
 *
 * `proposal accept/reject/rollback` and `doctor --recover-tx --write` must run
 * the same roll-forward / rollback logic; a second copy of the rules is how the
 * manual path drifted from the automatic one. The handlers here are idempotent:
 * every ledger append carries a stable eventId and every artifact write checks
 * the on-disk state first, so recovery may be repeated or interrupted.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { exists, readJson, readJsonl, sha256, writeJsonAtomic, writeJsonl } from './util.js'
import { findProjectRoot } from './scope.js'
import {
  appendLedger,
  beginStoreTx,
  commitStoreTx,
  finalizeMemoryRowsForTx,
  finishStoreTx,
  fsyncDir,
  layout,
  StoreRecoveryError,
  type RecoverStoreTxHandlers,
  type StoreScopeOptions,
  type StoreTxRecord,
} from './store-lock.js'
import {
  amendMemory,
  appendProposalMemory,
  memoryWrites,
  readMemory,
  retireMemory,
} from './store-memory.js'
import type { MemoryProposalInput, MemoryRecord } from './store-memory.js'
import { moveProposal, readSkill, rollbackSkillTx, settleProposalIdempotent, writeSkill } from './store.js'
import type { StoredProposal } from './store.js'

type TxOpts = StoreScopeOptions

function ledgerRows(scope: string, opts: TxOpts): Record<string, unknown>[] {
  const file = layout(scope, opts).ledger
  if (!exists(file)) return []
  try {
    return readJsonl<Record<string, unknown>>(file)
  } catch {
    return []
  }
}

function hasLedgerEventId(scope: string, eventId: string, opts: TxOpts): boolean {
  return ledgerRows(scope, opts).some((row) => row && row.eventId === eventId)
}

function hasLedgerEvent(scope: string, predicate: (row: Record<string, unknown>) => boolean, opts: TxOpts): boolean {
  return ledgerRows(scope, opts).some((row) => Boolean(row) && predicate(row))
}

function proposalFile(scope: string, id: string, bucket: string, opts: TxOpts): string {
  const paths = layout(scope, opts)
  const dir = bucket === 'rolled_back' ? paths.rolledBack : (paths as unknown as Record<string, string>)[bucket]
  return path.join(dir ?? paths.pending, `${id}.json`)
}

function readProposalFrom(scope: string, id: string, bucket: string, opts: TxOpts): StoredProposal | null {
  const file = proposalFile(scope, id, bucket, opts)
  if (!exists(file)) return null
  try {
    return readJson<StoredProposal | null>(file)
  } catch {
    return null
  }
}

function findProposal(scope: string, id: string, opts: TxOpts): StoredProposal | null {
  return (
    readProposalFrom(scope, id, 'merged', opts) ??
    readProposalFrom(scope, id, 'pending', opts) ??
    readProposalFrom(scope, id, 'rejected', opts) ??
    readProposalFrom(scope, id, 'rolled_back', opts)
  )
}

function memoryRowsForTx(scope: string, tx: StoreTxRecord, opts: TxOpts): MemoryRecord[] {
  return readMemory(scope, opts).filter((row) => row && row.txId === tx.txId)
}

/** Whether a prepared memory transaction already has an uncommitted change on disk. */
export function memoryTxApplied(scope: string, tx: StoreTxRecord, opts: TxOpts = {}): boolean {
  if (tx?.proposalScope !== 'memory') return false
  if (memoryRowsForTx(scope, tx, opts).length > 0) return true
  const id = typeof tx.proposalId === 'string' ? tx.proposalId : null
  if (!id) return false
  return memoryWrites(readMemory(scope, opts), id).length > 0
}

function ensureMemoryAcceptEvent(scope: string, tx: StoreTxRecord, opts: TxOpts): void {
  if (tx.op !== 'proposal.accept' || tx.proposalScope !== 'memory') return
  const rows = memoryRowsForTx(scope, tx, opts)
  if (rows.length === 0) return
  const action = typeof tx.action === 'string' ? tx.action : rows[0]?.supersedes ? 'amend' : rows[0]?.retiredBy ? 'retire' : 'add'
  if (action === 'amend') {
    const row = rows.find((entry) => entry.supersedes) ?? rows[0]
    if (!row) return
    const opSeq = Number.isInteger(row.opSeq) ? (row.opSeq as number) : 1
    const eventId = `${tx.txId}:memory.amend:${opSeq}`
    if (hasLedgerEventId(scope, eventId, opts)) return
    if (hasLedgerEvent(scope, (entry) => entry.event === 'memory:amend' && entry.proposal === tx.proposalId && entry.id === row.id, opts)) return
    appendLedger(scope, {
      ts: row.ts ?? new Date().toISOString(),
      scope,
      event: 'memory:amend',
      proposal: tx.proposalId,
      superseded: row.supersedes ?? null,
      id: row.id,
      txId: tx.txId,
      eventId,
    }, opts)
  } else if (action === 'retire') {
    const row = rows.find(
      (entry) => entry.retiredBy === tx.proposalId || entry.pendingRetireBy === tx.proposalId,
    ) ?? rows[0]
    if (!row) return
    const opSeq = Number.isInteger(row.opSeq) ? (row.opSeq as number) : 1
    const eventId = `${tx.txId}:memory.retire:${opSeq}`
    if (hasLedgerEventId(scope, eventId, opts)) return
    if (hasLedgerEvent(scope, (entry) => entry.event === 'memory:retire' && entry.proposal === tx.proposalId && entry.id === row.id, opts)) return
    appendLedger(scope, {
      ts: row.ts ?? new Date().toISOString(),
      scope,
      event: 'memory:retire',
      proposal: tx.proposalId,
      id: row.id,
      ...(typeof row.retiredReason === 'string'
        ? { reason: row.retiredReason }
        : typeof row.pendingRetiredReason === 'string'
          ? { reason: row.pendingRetiredReason }
          : {}),
      txId: tx.txId,
      eventId,
    }, opts)
  }
}

function ensureMemoryRollbackEvent(scope: string, tx: StoreTxRecord, opts: TxOpts): void {
  if (tx.op !== 'proposal.rollback' || tx.proposalScope !== 'memory') return
  const id = typeof tx.proposalId === 'string' ? tx.proposalId : null
  if (!id) return
  const merged = readProposalFrom(scope, id, 'merged', opts)
  const memoryRollback = (merged as { memoryRollback?: { after?: unknown } } | null)?.memoryRollback
  const after = memoryRollback && typeof memoryRollback.after === 'string' ? memoryRollback.after : null
  if (!after) return
  const already = hasLedgerEvent(
    scope,
    (row) => row.event === 'memory:rollback' && row.proposal === id &&
      (row.memoryRollbackHash === after || row.memoryRollbackHash === undefined),
    opts,
  )
  if (already) return
  appendLedger(scope, {
    ts: new Date().toISOString(),
    scope,
    event: 'memory:rollback',
    proposal: id,
    count: merged?.action === 'amend' ? 2 : 1,
    memoryRollbackHash: after,
    txId: tx.txId,
    eventId: `${tx.txId}:memory.rollback`,
  }, opts)
}

/**
 * Undo an uncommitted memory accept (prepared journal) for reject/manual
 * recovery: append-only history is kept, but the row is marked `rolled_back`
 * (or the superseded/retired row is restored) and a `tx:rollback` audit row is
 * written, so recall/export do not consume an uncommitted claim.
 */
function rollbackMemoryAcceptTx(scope: string, tx: StoreTxRecord, opts: TxOpts): void {
  if (tx.op !== 'proposal.accept' || tx.proposalScope !== 'memory') return
  const proposalId = typeof tx.proposalId === 'string' ? tx.proposalId : null
  const action = typeof tx.action === 'string' ? tx.action : null
  const entries = readMemory(scope, opts)
  const eventId = `${tx.txId}:tx.rollback`
  const replacementIds = new Set<string>()
  if (action === 'amend' || action === null) {
    for (const row of entries) {
      if (!row || !row.supersedes) continue
      if (row.txId === tx.txId || (proposalId !== null && row.proposal === proposalId && (row.status === 'merged' || row.status === 'pending'))) {
        replacementIds.add(row.id)
      }
    }
  }
  // Collect the rows this transaction wrote. The uncommitted add/amend row is
  // removed (it was never committed); a superseded/retired row is restored.
  const next: MemoryRecord[] = []
  let changed = false
  for (const row of entries) {
    if (!row) {
      next.push(row)
      continue
    }
    const retiring =
      action === 'retire' ||
      (action === null && proposalId !== null && (row.retiredBy === proposalId || row.pendingRetireBy === proposalId))
    if (retiring && (row.retiredBy === proposalId || row.txId === tx.txId)) {
      changed = true
      const restored: MemoryRecord = { ...row, status: 'merged' }
      delete restored.retiredBy
      delete restored.retirementHash
      delete restored.retiredAt
      delete restored.retiredReason
      delete restored.pendingRetireBy
      delete restored.pendingRetirementHash
      delete restored.pendingRetiredAt
      delete restored.pendingRetiredReason
      delete restored.txId
      delete restored.opSeq
      next.push(restored)
      continue
    }
    if (replacementIds.has(row.id) && (row.status === 'merged' || row.status === 'pending')) {
      changed = true
      continue // drop the uncommitted replacement row
    }
    if (row.supersededBy && replacementIds.has(row.supersededBy) && row.status === 'superseded') {
      changed = true
      const restored: MemoryRecord = { ...row, status: 'merged' }
      delete restored.supersededBy
      delete restored.supersededAt
      next.push(restored)
      continue
    }
    if (action !== 'retire' && proposalId !== null && row.proposal === proposalId && !row.supersedes && !row.retiredBy &&
        (row.status === 'merged' || row.status === 'pending')) {
      changed = true
      continue // drop the uncommitted add row
    }
    next.push(row)
  }
  if (!changed) return
  // Record the compensation before the destructive memory change: if the
  // ledger is broken the journal stays prepared and the retry completes both.
  if (!hasLedgerEventId(scope, eventId, opts)) {
    appendLedger(scope, {
      ts: new Date().toISOString(),
      scope,
      event: 'tx:rollback',
      txId: tx.txId,
      proposalId,
      memoryAction: action ?? 'unknown',
      reason: 'tx:crash-rollback',
      eventId,
    }, opts)
  }
  writeJsonl(layout(scope, opts).memory, next, { ...(scope === 'user' ? { mode: 0o600 } : {}) })
}

/** Ensure a committed skill accept has both its live body and its skill:write row. */
function ensureSkillAcceptApplied(scope: string, tx: StoreTxRecord, opts: TxOpts): void {
  if (tx.op !== 'proposal.accept' || tx.proposalScope !== 'skill') return
  const target = typeof tx.target === 'string' ? tx.target : null
  const proposalId = typeof tx.proposalId === 'string' ? tx.proposalId : null
  if (!target || !proposalId) return
  const settleMeta = (tx.settleMeta ?? {}) as Record<string, unknown>
  const afterHash = typeof settleMeta.afterHash === 'string' ? settleMeta.afterHash : null
  const beforeHash = typeof settleMeta.beforeHash === 'string' ? settleMeta.beforeHash : null
  const proposal = findProposal(scope, proposalId, opts)
  const expected = proposal?.patch?.after
  const live = readSkill(scope, target, opts)
  const eventId = `${tx.txId}:skill.write`
  if (typeof expected === 'string' && sha256(expected).slice(0, 12) === afterHash && (live === null || live.text !== expected)) {
    // The committed body did not survive (or the write never landed): rewrite
    // it through writeSkill, which appends skill:write idempotently.
    writeSkill(scope, target, expected, { reason: `proposal:${proposalId}`, txId: tx.txId, eventId }, opts)
    return
  }
  const recorded = hasLedgerEventId(scope, eventId, opts) ||
    hasLedgerEvent(scope, (row) => row.event === 'skill:write' && row.skill === target && row.reason === `proposal:${proposalId}`, opts)
  if (recorded) return
  if (!afterHash) return
  appendLedger(scope, {
    ts: new Date().toISOString(),
    scope,
    event: 'skill:write',
    skill: target,
    reason: `proposal:${proposalId}`,
    before: beforeHash,
    after: afterHash,
    txId: tx.txId,
    eventId,
  }, opts)
}

/** Re-apply a committed memory accept if its row was lost before the journal committed. */
function ensureMemoryAcceptApplied(scope: string, tx: StoreTxRecord, opts: TxOpts): void {
  if (tx.op !== 'proposal.accept' || tx.proposalScope !== 'memory') return
  const proposalId = typeof tx.proposalId === 'string' ? tx.proposalId : null
  if (!proposalId) return
  let rows = memoryRowsForTx(scope, tx, opts)
  if (rows.length === 0) {
    const proposal = findProposal(scope, proposalId, opts)
    if (!proposal) {
      throw new StoreRecoveryError(
        `committed memory transaction ${tx.txId} has no memory row and proposal ${proposalId} is missing; cannot roll forward`,
      )
    }
    const project = (proposal.project ?? findProjectRoot(opts.cwd ?? process.cwd(), { home: os.homedir() })) as string | null
    const action = proposal.action ?? 'add'
    if (action === 'add') {
      appendProposalMemory(scope, proposal as MemoryProposalInput, project, { ...opts, txId: tx.txId, opSeq: 1 })
    } else if (action === 'amend') {
      const amended = amendMemory(scope, proposal as MemoryProposalInput, { ...opts, txId: tx.txId, opSeq: 1 })
      if (amended.error) {
        throw new StoreRecoveryError(
          `committed memory amend ${proposalId} could not be re-applied: ${amended.error}; journal retained`,
        )
      }
    } else if (action === 'retire') {
      const retired = retireMemory(scope, proposal as MemoryProposalInput, { ...opts, txId: tx.txId, opSeq: 1 })
      if (retired.error) {
        throw new StoreRecoveryError(
          `committed memory retire ${proposalId} could not be re-applied: ${retired.error}; journal retained`,
        )
      }
    } else {
      throw new StoreRecoveryError(`committed memory transaction ${tx.txId} has unsupported action ${String(action)}`)
    }
    rows = memoryRowsForTx(scope, tx, opts)
    if (rows.length === 0) {
      throw new StoreRecoveryError(
        `committed memory transaction ${tx.txId} still has no memory row after re-applying ${proposalId}; journal retained`,
      )
    }
  }
  finalizeMemoryRowsForTx(scope, tx, opts)
  // If the row had to be re-created it received a fresh id; keep the merged
  // proposal pointing at the row that now exists so reconciliation and
  // rollback agree about which memory row this merge owns.
  const settleMemoryId = (tx.settleMeta as Record<string, unknown> | undefined)?.memoryId
  const appliedRow = rows.find((row) => row && (row.proposal === proposalId || row.id === settleMemoryId)) ?? rows[0]
  if (appliedRow && typeof appliedRow.id === 'string' && appliedRow.id !== settleMemoryId) {
    const mergedFile = proposalFile(scope, proposalId, 'merged', opts)
    if (exists(mergedFile)) {
      try {
        const merged = readJson<Record<string, unknown> | null>(mergedFile)
        if (merged && typeof merged === 'object') {
          writeJsonAtomic(mergedFile, { ...merged, memoryId: appliedRow.id }, { ...(scope === 'user' ? { mode: 0o600 } : {}), fsync: true })
          fsyncDir(path.dirname(mergedFile))
        }
      } catch {
        /* the ledger row and memory row are consistent; proposal memoryId is best-effort */
      }
    }
  }
  ensureMemoryAcceptEvent(scope, tx, opts)
}

/**
 * Roll back a `prepared` transaction.
 *
 * Skills are restored/removed. A prepared memory accept has already written an
 * append-only row: rather than deleting history, recovery publishes the row and
 * records the missing memory:amend/retire event, leaving the proposal pending
 * for the retry to settle (or for `proposal reject` to refuse with the reason).
 * `doctor --recover-tx` refuses to archive that case instead of calling this.
 */
export function rollbackProposalTx(
  scope: string,
  tx: StoreTxRecord,
  opts: TxOpts = {},
  memoryPrepared: 'roll-forward' | 'roll-back' = 'roll-forward',
): void {
  if (tx.op === 'proposal.accept') {
    if (tx.proposalScope === 'skill' && typeof tx.target === 'string') {
      rollbackSkillTx(
        scope,
        tx.target,
        (tx.previousSkillText ?? null) as string | null,
        { reason: 'tx:crash-rollback', txId: tx.txId, eventId: `${tx.txId}:tx.rollback` },
        opts,
      )
    } else if (tx.proposalScope === 'memory') {
      if (memoryPrepared === 'roll-back') {
        rollbackMemoryAcceptTx(scope, tx, opts)
      } else if (memoryRowsForTx(scope, tx, opts).length > 0) {
        ensureMemoryAcceptEvent(scope, tx, opts)
        finalizeMemoryRowsForTx(scope, tx, opts)
      }
    }
    return
  }
  if (tx.op === 'proposal.rollback') {
    if (tx.proposalScope === 'skill' && typeof tx.target === 'string') {
      rollbackSkillTx(
        scope,
        tx.target,
        (tx.mergedBody ?? null) as string | null,
        { reason: 'tx:rollback-undo', txId: tx.txId, eventId: `${tx.txId}:tx.rollback` },
        opts,
      )
    } else if (tx.proposalScope === 'memory') {
      ensureMemoryRollbackEvent(scope, tx, opts)
    }
    return
  }
  if (tx.op === 'proposal.reject') {
    const id = typeof tx.proposalId === 'string' ? tx.proposalId : null
    if (!id) return
    const landed = readProposalFrom(scope, id, 'rejected', opts)
    if (landed) {
      settleProposalIdempotent(scope, id, 'pending', 'rejected', {
        reason: (tx.settleMeta as Record<string, unknown> | undefined)?.reason ?? 'manual',
        txId: tx.txId,
        eventId: `${tx.txId}:proposal.rejected`,
      }, opts)
    }
  }
}

/** Roll forward a `committed` transaction, idempotently. */
export function rollForwardProposalTx(scope: string, tx: StoreTxRecord, opts: TxOpts = {}): void {
  const settleMeta = ((tx.settleMeta ?? {}) as Record<string, unknown>)
  if (tx.op === 'proposal.accept') {
    const id = typeof tx.proposalId === 'string' ? tx.proposalId : null
    if (!id) return
    if (tx.proposalScope === 'memory') ensureMemoryAcceptApplied(scope, tx, opts)
    if (tx.proposalScope === 'skill') ensureSkillAcceptApplied(scope, tx, opts)
    settleProposalIdempotent(scope, id, 'pending', 'merged', {
      ...(Object.keys(settleMeta).length > 0 ? settleMeta : { reason: 'accepted' }),
      txId: tx.txId,
      eventId: `${tx.txId}:proposal.merged`,
    }, opts)
    return
  }
  if (tx.op === 'proposal.rollback') {
    const id = typeof tx.proposalId === 'string' ? tx.proposalId : null
    if (!id) return
    if (tx.proposalScope === 'memory') ensureMemoryRollbackEvent(scope, tx, opts)
    settleProposalIdempotent(scope, id, 'merged', 'rolled_back', {
      ...(Object.keys(settleMeta).length > 0 ? settleMeta : { reason: 'manual' }),
      txId: tx.txId,
      eventId: `${tx.txId}:proposal.rolled_back`,
    }, opts)
    return
  }
  if (tx.op === 'proposal.reject') {
    const id = typeof tx.proposalId === 'string' ? tx.proposalId : null
    if (!id) return
    settleProposalIdempotent(scope, id, 'pending', 'rejected', {
      ...(Object.keys(settleMeta).length > 0 ? settleMeta : { reason: 'manual' }),
      txId: tx.txId,
      eventId: `${tx.txId}:proposal.rejected`,
    }, opts)
  }
}

export interface ProposalRecoveryOptions {
  /** How a prepared memory accept is recovered: complete it on accept retry, or roll it back for reject/manual recovery. */
  memoryPrepared?: 'roll-forward' | 'roll-back'
}

export function createProposalRecoveryHandlers(
  scope: string,
  opts: TxOpts = {},
  { memoryPrepared = 'roll-forward' }: ProposalRecoveryOptions = {},
): RecoverStoreTxHandlers {
  return {
    rollback: (tx) => rollbackProposalTx(scope, tx, opts, memoryPrepared),
    rollForward: (tx) => rollForwardProposalTx(scope, tx, opts),
  }
}

/**
 * Reject a pending proposal inside a transaction.
 *
 * The move lands before the journal commits, matching accept: if the ledger
 * append fails after the rejected file is written, the journal is committed and
 * recovery finishes the `proposal:rejected` row. If nothing landed, the journal
 * is cleared and the error is rethrown with the proposal still pending.
 */
export function rejectProposalTx(
  scope: string,
  id: string,
  extra: Record<string, unknown> = {},
  opts: TxOpts = {},
): { moved: boolean; txId: string | null; recovered?: boolean } {
  const paths = layout(scope, opts)
  const tx = beginStoreTx(scope, {
    op: 'proposal.reject',
    proposalId: id,
    settleMeta: extra,
  }, opts)
  const meta = { ...extra, txId: tx.txId, eventId: `${tx.txId}:proposal.rejected` }
  try {
    const moved = moveProposal(scope, id, 'pending', 'rejected', meta, opts)
    if (!moved) {
      finishStoreTx(scope, opts)
      return { moved: false, txId: tx.txId }
    }
    commitStoreTx(scope, { op: 'proposal.reject', proposalId: id, settleMeta: extra }, opts)
    finishStoreTx(scope, opts)
    return { moved: true, txId: tx.txId }
  } catch (err) {
    const rejectedFile = path.join(paths.rejected, `${id}.json`)
    const landed = exists(rejectedFile)
    if (landed) {
      try {
        commitStoreTx(scope, { op: 'proposal.reject', proposalId: id, settleMeta: extra }, opts)
      } catch {
        /* journal may already be committed; recovery still sees the rejected file */
      }
    } else {
      try {
        finishStoreTx(scope, opts)
      } catch {
        /* keep the original error */
      }
    }
    throw err
  }
}

export { readProposalFrom }
