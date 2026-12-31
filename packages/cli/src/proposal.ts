/**
 * Proposal review and filing commands.
 *
 * Validation lives in proposal-validate.mjs and persistence in proposal-apply.mjs;
 * exports stay re-exported here for compatibility.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { createInterface } from 'node:readline/promises'
import { replayTaskHash, validateReplayTask } from './replay.js'
import { findRelatedAssets } from './recall.js'
import { RiskError, classify, passesGate, resolveSkillVerification, runBlocker, touchesProtected } from './risk.js'
import { discoverProjectRoot, findProjectRoot } from './scope.js'
import { ValidationError, assertProposalId, assertProposalShape, assertProposalSkillName } from './validate.js'
import { StoreRecoveryError, acquireStoreLock, amendMemory, appendLedger, appendProposalMemory, appliedMemory, assertLedgerWritable, assertNoPendingStoreTx, beginStoreTx, commitStoreTx, finishStoreTx, layout, memoryWrites, listProposals, listReplayRuns, memoryFence, moveProposal, memoryHash, readMemory, readSkill, recoverStoreTx, removeSkill, rollbackSkillTx, settleProposalIdempotent, showVersion, readReplayRun, readReplayTask, retireMemory, writeProposal, writeSkill } from './store.js'
import { LedgerWriteError } from './ledger.js'
import { createProposalRecoveryHandlers, rejectProposalTx } from './tx-recovery.js'
import { refusalOf } from './refusal.js'
import { exists, oneLine, readJsonl, sha256, today } from './util.js'
import { die, finish, out, resolveContext } from './cli-core.js'
import { mergedLiveState, observedSessions, pendingInOtherScopes, proposalElsewhere, rollbackMergedProposal, skillDescriptionUsage } from './views.js'
import { MEMORY_SKILL, generateMemorySkill } from './export.js'
import { acceptAllInteractively, refreshMemorySkill, rejectPendingProposal, rollbackProposal, undoSkillWrite } from './proposal-apply.js'
import {
  PATCH_PREVIEW_CHARS,
  PATCH_PREVIEW_LINES,
  applyMemoryHistory,
  judgeProposal,
  applyRejectionHistory,
  checkProposalLimit,
  hydrateReplay,
  inheritedSkill,
  measuredCommands,
  noProposalHere,
  previewPatch,
  proposalUsage,
  replayRunHistory,
  settledCopy,
  verificationStatusOf,
} from './proposal-validate.js'
import { classifyEvidenceTier, summarizeEvidenceTrust } from './evidence-trust.js'
import { projectKnowledgeState, summarizeKnowledgeStates } from './knowledge-state.js'
import { evidenceDigestOf, evidenceStatusOf, proposalDigestOf, resolveEvidence, snapshotEvidence } from './evidence-chain.js'
import type { RelatedAsset } from './recall.js'
import type { CliFlags } from './types.js'
import type { TeamStateLike } from './cli-core.js'
import type { StoreError, StoreTxRecord, SkillRead, SkillVersion, StoredProposal } from './store.js'
import type { MemoryProposalInput } from './store.js'

import { cmdProposalList, cmdProposalShow, cmdProposalVerify, readLedgerRowsSafe } from './proposal-read.js'

export { verificationStatusOf, claimWords, applyMemoryHistory, applyRejectionHistory, checkProposalLimit, noProposalHere, skillFence, judgeProposal, settledCopy, PATCH_PREVIEW_LINES, PATCH_PREVIEW_CHARS, previewPatch, replayRunHistory, hydrateReplay, measuredCommands, inheritedSkill } from './proposal-validate.js'
export { acceptAllInteractively } from './proposal-apply.js'
export { cmdPropose } from './proposal-propose.js'

export function cmdProposal(flags: CliFlags, args: string[], cwd: string): Promise<void> | void {
  const { scope, config } = resolveContext({ flags, cwd })
  const action = args[0] ?? 'list'
  const id = args[1]

  // One attended decision for the current set of proposals that independently
  // pass the ordinary gate. Each write still goes through `accept <id>` in a
  // fresh process, preserving its lock, hash fences, and audit record.
  if (action === 'accept' && flags.all) {
    if (id !== undefined) die('proposal accept --all cannot be combined with a proposal id', 2)
    return acceptAllInteractively(scope, cwd, config, flags)
  }

  if (action === 'list') return cmdProposalList(scope, config, flags, cwd)

  if (!id) die(`proposal ${action} requires an id`, 2)
  try {
    assertProposalId(id)
  } catch (err) {
    if (err instanceof ValidationError) die(err.message, 2)
    throw err
  }

  if (action === 'verify') return cmdProposalVerify(scope, id, flags, cwd)
  if (action === 'show') return cmdProposalShow(scope, id, config, flags, cwd)

  const release = acquireStoreLock(scope, { cwd })
  try {
    // Auto-recover any incomplete multi-file accept left by a prior crash
    // before mutating proposals (accept, reject, or rollback).
    let recovery: ReturnType<typeof recoverStoreTx> | null = null
    if (['accept', 'reject', 'rollback'].includes(action)) {
      recovery = recoverStoreTx(scope, {
        cwd,
        // A retried accept completes an already-written memory change (its
        // idempotent retry semantics); reject/rollback undo an uncommitted one.
        handlers: createProposalRecoveryHandlers(scope, { cwd }, {
          memoryPrepared: action === 'accept' ? 'roll-forward' : 'roll-back',
        }),
      })
    }
    if (action === 'accept') {
    const proposal = listProposals(scope, 'pending', { cwd }).find((p) => p.id === id)
    if (!proposal) {
      // "Already merged" is the settled case the exit-code table reserves `4`
      // for; an id that exists nowhere is a bad invocation (`2`). Both used to
      // be a plain `die`, which reported `1` and told the caller nothing.
      const done = settledCopy(scope, id, cwd)
      if (done) die(`${id} is already ${done.bucket}; nothing to accept`, 4)
      die(noProposalHere(id, scope, cwd), 2)
    }
    if (flags['review-token'] !== undefined && flags['review-token'] !== sha256(JSON.stringify(proposal))) {
      die(`${id} changed after review. Review the pending proposal again.`, 3)
    }
    if (proposal.id !== id) die(`proposal ${id} is stored under a different id (${proposal.id})`, 3)
    const settled = settledCopy(scope, id, cwd)
    if (settled) {
      die(
        `${id} is already ${settled.bucket}; the pending copy is a duplicate (an interrupted move). ` +
          `Inspect ${id}.json in both directories before deleting either`,
        4,
      )
    }

    // One definition of "what would accept do with this", shared with `report`
    // and `explain`: the preview cannot drift from the command it previews,
    // because there is no second copy of the order for it to drift into.
    const decision = judgeProposal(scope, proposal, { cwd, config, force: Boolean(flags.force) })
    if (!decision.merge) {
      // A refusal that settles frees the pending slot with the kernel's own
      // sentence; one that does not leaves the proposal waiting for a human.
      if (decision.settle) rejectProposalTx(scope, id, { reason: decision.reason }, { cwd })
      die(decision.message, decision.exit)
    }
    const { risk, overrode: overrideReason } = decision
    // Preflight the ledger before any artifact or journal is created: a torn
    // tail, invalid JSON line, or damaged chain fails here with the proposal
    // still pending and no half-applied store state.
    assertLedgerWritable(scope, { cwd })

    let beforeHash: string | null = null
    let afterHash: string | null = null
    let memoryId: string | null | undefined = null
    // The body `accept` replaced, kept so a settle that fails can put it back.
    let previousSkill: SkillRead | null = null
    // False when the target already held this patch: an apply that died between the
    // write and the settle. There is then nothing to put back, and saying so is the
    // difference between a rollback and a claim of one.
    let wroteSkill = false
    if (proposal.scope === 'skill') {
      const text = proposal.patch?.after
      if (!text) die(`${id} has no patch.after to apply`)
      // What the target holds now, captured before the write: it is the only copy
      // of the previous body that does not depend on the version snapshot landing,
      // and it is what an interrupted apply has to put back.
      previousSkill = readSkill(scope, proposal.target as string, { cwd })
      const skillTx = beginStoreTx(
        scope,
        {
          op: 'proposal.accept',
          proposalId: id,
          proposalScope: 'skill',
          target: proposal.target,
          previousSkillText: previousSkill ? previousSkill.text : null,
        },
        { cwd },
      )
      try {
        if (previousSkill !== null && previousSkill.text === text) {
          // This proposal's own body is already on disk: finish it with the hashes
          // apply would have recorded, without writing again. For `add` there is no
          // prior body, so a rollback still removes the skill instead of restoring
          // an identical one; for `amend` the prior body is the one the proposal
          // recorded, and the interrupted write already stored it as a version — so
          // a rollback restores that instead of rewriting what it means to undo.
          afterHash = previousSkill.hash.slice(0, 12)
          beforeHash = proposal.action === 'amend' ? (proposal.baseHash ?? null) : null
          // The body is already on disk, but the interrupted apply may have
          // died before recording skill:write. Backfill it idempotently so a
          // retry never settles a live skill with no audit row.
          const recorded = readLedgerRowsSafe(layout(scope, { cwd }).ledger).some(
            (row) => row && row.event === 'skill:write' && row.skill === proposal.target && row.reason === `proposal:${id}`,
          )
          if (!recorded) {
            appendLedger(scope, {
              ts: new Date().toISOString(),
              scope,
              event: 'skill:write',
              skill: proposal.target,
              reason: `proposal:${id}`,
              before: beforeHash,
              after: afterHash,
              txId: skillTx.txId,
              eventId: `${skillTx.txId}:skill.write`,
            }, { cwd })
          }
        } else {
          const written = writeSkill(
            scope,
            proposal.target as string,
            text,
            { reason: `proposal:${id}`, txId: skillTx.txId, eventId: `${skillTx.txId}:skill.write` },
            { cwd },
          )
          beforeHash = written.before
          afterHash = written.after
          wroteSkill = true
        }
      } catch (err) {
        if (err instanceof ValidationError && !(err instanceof LedgerWriteError)) {
          // Defence in depth: the judge already refuses an unusable body, so
          // nothing reaches here today. It stays because `writeSkill` guards
          // every writer, and a body that can never be applied must not keep a
          // pending slot — the same reason a refusal the judge settles moves the
          // proposal to `rejected/` before it dies.
          finishStoreTx(scope, { cwd })
          rejectProposalTx(scope, id, { reason: err.message }, { cwd })
          die(`${id} rejected: ${err.message}`, 3)
        }
        // A ledger/IO failure is never "the body is invalid". Put the skill
        // back (idempotent: writeSkill already restores on its own ledger
        // failure), and keep the prepared journal only while compensation has
        // not succeeded, so a retry recovers from a clean state.
        let compensationError: unknown = null
        try {
          rollbackSkillTx(
            scope,
            proposal.target as string,
            previousSkill ? previousSkill.text : null,
            { reason: 'tx:ledger-failure', txId: skillTx.txId, eventId: `${skillTx.txId}:tx.rollback` },
            { cwd },
          )
        } catch (compErr) {
          compensationError = compErr
        }
        if (!compensationError) finishStoreTx(scope, { cwd })
        const failure = err as NodeJS.ErrnoException & { code?: string }
        const isLedger = err instanceof LedgerWriteError || /^ERR_LEDGER_/.test(String(failure.code ?? ''))
        const errorCode = err instanceof LedgerWriteError ? err.code : null
        const cause = isLedger
          ? `ledger write failed (${errorCode ?? failure.code ?? 'ERR_LEDGER_IO'}): ${failure.message}`
          : `could not write skill ${proposal.target} (${failure.code ?? failure.message})`
        die(
          `${id} not applied: ${cause}. ` +
            (compensationError
              ? `The skill could not be put back either (${(compensationError as Error).message}); ` +
                `the transaction journal was kept — fix ledger.jsonl and re-run \`nebis proposal accept ${id}\` ` +
                '(or `nebis doctor --recover-tx --write`).'
              : `Skill ${proposal.target} was put back and the proposal is still pending; ` +
                'fix the store or ledger and re-run.'),
          isLedger ? 3 : 2,
          errorCode,
        )
      }
    } else if (decision.appliedId) {
      beginStoreTx(
        scope,
        {
          op: 'proposal.accept',
          proposalId: id,
          proposalScope: 'memory',
          target: proposal.target,
          action: proposal.action,
        },
        { cwd },
      )
      memoryId = decision.appliedId
    } else if (proposal.scope === 'memory') {
      const memTx = beginStoreTx(
        scope,
        {
          op: 'proposal.accept',
          proposalId: id,
          proposalScope: 'memory',
          target: proposal.target,
          action: proposal.action,
        },
        { cwd },
      )
      try {
        if (proposal.action === 'add') {
          const project = (proposal.project ?? findProjectRoot(cwd, { home: os.homedir() })) as string | null
          const entry = appendProposalMemory(scope, proposal as MemoryProposalInput, project, { cwd, txId: memTx.txId, opSeq: 1 })
          memoryId = entry.id
        } else if (proposal.action === 'amend') {
          const amended = amendMemory(scope, proposal as MemoryProposalInput, { cwd, txId: memTx.txId, opSeq: 1 })
          if (amended.error) {
            finishStoreTx(scope, { cwd })
            rejectProposalTx(scope, id, { reason: amended.error }, { cwd })
            die(`${id} rejected: ${amended.error}`, 3)
          }
          memoryId = amended.id
        } else if (proposal.action === 'retire') {
          const retired = retireMemory(scope, proposal as MemoryProposalInput, { cwd, txId: memTx.txId, opSeq: 1 })
          if (retired.error) {
            finishStoreTx(scope, { cwd })
            rejectProposalTx(scope, id, { reason: retired.error }, { cwd })
            die(`${id} rejected: ${retired.error}`, 3)
          }
          memoryId = retired.id
        } else {
          finishStoreTx(scope, { cwd })
          die(`${id}: unknown memory action: ${proposal.action}`, 3)
        }
      } catch (err) {
        if (err instanceof LedgerWriteError) {
          // The memory row is written (pending/retired) but the ledger event is
          // missing. Keep the prepared journal: the next accept/reject recovery
          // publishes the row and appends the event exactly once, then the
          // retry settles (or reject explains why it cannot).
          const errorCode = err.code
          die(
            `${id} not applied: ledger write failed (${errorCode}): ${err.message}. ` +
              `The memory change was kept uncommitted and the transaction journal retained; ` +
              `fix ledger.jsonl and re-run \`nebis proposal accept ${id}\` (or \`nebis doctor --recover-tx --write\`).`,
            3,
            errorCode,
          )
        }
        finishStoreTx(scope, { cwd })
        throw err
      }
    }

    const acceptTeamState = config.__teamState as TeamStateLike | undefined
    const policyHash = typeof acceptTeamState?.policyHash === 'string' ? acceptTeamState.policyHash : null
    // What the evidence resolves to at the moment of acceptance. This is
    // recorded beside — never over — the proposal's original snapshot, so a
    // change between propose and accept is visible in the decision record.
    const acceptObserved = observedSessions(scope, cwd)
    const acceptedEvidenceSnapshot = snapshotEvidence(proposal, acceptObserved, { proposalScope: scope, cwd })
    const acceptedEvidenceDigest = evidenceDigestOf(acceptedEvidenceSnapshot)
    const acceptedEvidenceStatus = evidenceStatusOf(proposal, acceptObserved, { proposalScope: scope, cwd }).status
    const settleMeta = {
      reason: 'accepted',
      risk: risk.risk,
      beforeHash,
      afterHash,
      memoryId,
      // 合并后的 memoryId 指向生效行，另存原提案的目标以便核验修订来源。
      ...(proposal.scope === 'memory' && proposal.action === 'amend' ? { sourceMemoryId: proposal.memoryId } : {}),
      ...(policyHash ? { policyHash } : {}),
      // `--force` is a human override, not a pass. Record which rule was
      // overridden, or a forced merge is indistinguishable afterwards from
      // one that cleared the gate on its own evidence.
      forced: Boolean(flags.force),
      overrode: overrideReason,
      acceptedEvidenceSnapshot,
      acceptedEvidenceDigest,
      acceptedEvidenceStatus,
    }
    const committedTx = commitStoreTx(
      scope,
      {
        op: 'proposal.accept',
        proposalId: id,
        proposalScope: proposal.scope,
        target: proposal.target,
        settleMeta,
      },
      { cwd },
    )
    const moveMeta = {
      ...settleMeta,
      txId: committedTx.txId,
      eventId: `${committedTx.txId}:proposal.merged`,
    }
    try {
      moveProposal(scope, id, 'pending', 'merged', moveMeta, { cwd })
      finishStoreTx(scope, { cwd })
    } catch (err) {
      // 目标文件已落盘后，删除源文件或追加账本仍可能失败。此时不得撤销已合并的正文，
      // 且保留 committed journal，供下一次 recoverStoreTx 幂等完成清理与账本写入。
      const failure = err as NodeJS.ErrnoException
      const errorCode = err instanceof LedgerWriteError ? err.code : null
      if (settledCopy(scope, id, cwd)?.bucket === 'merged') {
        die(
          `${id} merged, but cleanup or ledger write failed (${failure.code ?? failure.message}). ` +
            'The committed transaction journal was kept; run recovery or retry accept to finish settling.',
          errorCode ? 3 : 2,
          errorCode,
        )
      }
      finishStoreTx(scope, { cwd })
      // The change is already in the store and the proposal is not settled. Left
      // there, it is live but the record says it never happened: the next `accept`
      // refuses it as `add-over-existing` and files it under `rejected/`, and a
      // rollback that only looks at `merged/` will never find it. Put the target
      // back so the retry starts from the store the proposal was reviewed against.
      //
      // Only a skill has a good inverse here. A memory entry is append-only, so it
      // is left in place and named instead — claiming a rollback that did not
      // happen would be worse than the failure.
      const left = proposal.scope !== 'skill' ? 'not-undoable'
        : wroteSkill ? undoSkillWrite(scope, proposal.target as string, previousSkill, cwd) : 'nothing-to-undo'
      const where = `${id} not settled: the store could not record the merge (${failure.code ?? failure.message}). `
      die(
        where +
          (proposal.scope !== 'skill'
            ? `The ${proposal.scope} change was written but the proposal is still pending; ` +
              `fix the store and retry accept to verify and settle the existing change.`
            : left === 'nothing-to-undo'
              ? `Skill ${proposal.target} already carried this patch before this run; the proposal is still ` +
                `pending. Fix the store and re-run to settle it.`
              : left === null
                ? `Skill ${proposal.target} was put back; the proposal is still pending. Fix the store and re-run.`
                : `Skill ${proposal.target} could not be put back either (${left}) — it now carries this patch ` +
                  `while the proposal is still pending. Inspect it before re-running.`),
        errorCode ? 3 : 2,
        errorCode,
      )
    }
    // Accepting over a body that cannot be restored creates a merge that can
    // never be undone. Nothing said so at write time, and `doctor` only found it
    // afterwards — an operator should hear it while the change is in front of
    // them, not in a later report.
    const rollbackNote = (() => {
      if (proposal.scope !== 'skill' || typeof beforeHash !== 'string') return null
      let shown = null
      try {
        shown = showVersion(scope, proposal.target as string, beforeHash, { cwd })
      } catch {
        shown = null
      }
      if (shown === null) {
        return `this merge unpins ${beforeHash}, which is no longer stored — it cannot be rolled back`
      }
      if (!shown.restorable) {
        // The version is already named in this sentence; the problem detail
        // starts by naming it again, so drop that prefix.
        const detail = String(shown.problems[0] ?? 'unusable').replace(
          new RegExp(`^version ${beforeHash} of ${proposal.target}\\s*`),
          '',
        )
        return `this merge cannot be rolled back: version ${beforeHash} of ${proposal.target} is unrestorable (${detail})`
      }
      return null
    })()
    // A skill accepted into a scope that the *current* repository shadows is dead
    // on arrival here. Propose-time recording cannot know: the shadowing copy may
    // have appeared while the proposal waited. Same warning `export` gives, at the
    // moment it matters.
    const shadowNote = (() => {
      if (proposal.scope !== 'skill') return null
      // NOTE: `proposal.scope` is the *kind* of change (skill/memory), not the
      // store scope, which is the outer `scope`. Mixing the two made every
      // comparison against it meaningless.
      //
      // Resolution order is project -> user -> builtin, most specific first, so
      // the first scope in that list holding the name is the copy that loads.
      const order = ['project', 'user', 'builtin']
      const winner = order.find((other) => readSkill(other, proposal.target as string, { cwd }))
      if (!winner || winner === scope) return null
      if (order.indexOf(winner) > order.indexOf(scope)) return null
      return (
        `${proposal.target} is stored in ${scope} scope, but ${winner} also has it and ` +
        'loads first, so this copy is not read in this repository'
      )
    })()
    const memoryRefreshed = proposal.scope === 'memory' && !flags['no-export'] ? refreshMemorySkill(scope, cwd) : undefined
    out(
      {
        id,
        applied: true,
        risk: risk.risk,
        ...(memoryRefreshed !== undefined ? { memoryRefreshed } : {}),
        ...(rollbackNote ? { rollbackWarning: rollbackNote } : {}),
        ...(shadowNote ? { shadowWarning: shadowNote } : {}),
      },
      flags.json,
      `${id} applied (${risk.risk})` +
        (memoryRefreshed?.written ? '\nExported nebis-memory.' : '') +
        (memoryRefreshed?.refused
          ? `\nHost export refused by team admission gate: ${memoryRefreshed.blockingReasons.join(', ') || 'unknown'} (run \`nebis doctor --skills\`)`
          : '') +
        (memoryRefreshed === null ? '\nRun `nebis export --write` once to expose it to hosts.' : '') +
        (rollbackNote ? `\nWARNING: ${rollbackNote}` : '') +
        (shadowNote ? `\nWARNING: ${shadowNote}` : ''),
    )
    return
    }
    if (action === 'reject') {
      // If this invocation's recovery just rolled forward a committed reject
      // for this id, the operation the caller asked for is complete.
      if (
        recovery?.recovered &&
        (recovery.action === 'rolled_forward' || recovery.action === 'rolled_back') &&
        recovery.op === 'proposal.reject' &&
        recovery.proposalId === id &&
        settledCopy(scope, id, cwd)?.bucket === 'rejected'
      ) {
        const reason = flags.reason ?? 'manual'
        out({ id, rejected: true, recovered: true, reason }, flags.json, `${id} rejected (${reason})`)
        return
      }
      return rejectPendingProposal(scope, id, flags, cwd)
    }
    if (action === 'rollback') return rollbackProposal(scope, id, flags, cwd)
    die(`unknown proposal action: ${action}`, 2)
  } catch (error) {
    if (error instanceof LedgerWriteError) die(error.message, 3, error.code)
    if (error instanceof ValidationError || error instanceof StoreRecoveryError) die(error.message, 3)
    throw error
  } finally {
    release()
  }
}
