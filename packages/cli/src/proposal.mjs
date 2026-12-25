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
import { replayTaskHash, validateReplayTask } from './replay.mjs'
import { findRelatedAssets } from './recall.mjs'
import { RiskError, classify, passesGate, resolveSkillVerification, runBlocker, touchesProtected } from './risk.mjs'
import { discoverProjectRoot, findProjectRoot } from './scope.mjs'
import { ValidationError, assertProposalId, assertProposalShape, assertProposalSkillName } from './validate.mjs'
import { StoreRecoveryError, acquireStoreLock, amendMemory, appendProposalMemory, appliedMemory, assertNoPendingStoreTx, beginStoreTx, commitStoreTx, finishStoreTx, memoryWrites, listProposals, listReplayRuns, memoryFence, moveProposal, memoryHash, readMemory, readSkill, recoverStoreTx, removeSkill, settleProposalIdempotent, showVersion, readReplayRun, readReplayTask, retireMemory, writeProposal, writeSkill } from './store.mjs'
import { refusalOf } from './refusal.mjs'
import { exists, oneLine, sha256, today } from './util.mjs'
import { die, out, resolveContext } from './cli-core.mjs'
import { observedSessions, pendingInOtherScopes, proposalElsewhere, rollbackMergedProposal, skillDescriptionUsage } from './views.mjs'
import { MEMORY_SKILL, generateMemorySkill } from './export.mjs'
import { acceptAllInteractively, refreshMemorySkill, rejectPendingProposal, rollbackProposal, undoSkillWrite } from './proposal-apply.mjs'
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
} from './proposal-validate.mjs'

export { verificationStatusOf, claimWords, applyMemoryHistory, applyRejectionHistory, checkProposalLimit, noProposalHere, skillFence, judgeProposal, settledCopy, PATCH_PREVIEW_LINES, PATCH_PREVIEW_CHARS, previewPatch, replayRunHistory, hydrateReplay, measuredCommands, inheritedSkill } from './proposal-validate.mjs'
export { acceptAllInteractively } from './proposal-apply.mjs'

export function cmdProposal(flags, args, cwd) {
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

  if (action === 'list') {
    const broken = []
    const read = (bucket) => listProposals(scope, bucket, { cwd, onError: (err) => broken.push(err) })
    const pending = read('pending')
    const merged = read('merged')
    const rejected = read('rejected')
    const rolledBack = read('rolled_back')
    const elsewhere = pendingInOtherScopes(scope, cwd)
    // Each proposal is judged on its own run, but a reviewer reads them together:
    // three proposals that each cleared a one-sided test are not three independent
    // 95% findings. Say so where the reviewer is looking, and do not try to price
    // it exactly — the sample sizes differ and a fake "16%" is worse than a
    // sentence.
    const gatePending = pending.filter((entry) => entry?.scope === 'skill')
    const notes =
      gatePending.length > 1
        ? [
            `${gatePending.length} pending skill proposals were each judged on their own; judging several at once raises the chance that at least one is noise`,
          ]
        : []
    // `rejected (0)` while a file sits in rejected/ reads as an empty bucket. The
    // unreadable files are named at the bottom, but the count has to admit them
    // where it is read.
    const heading = (bucket, count, label = bucket) => {
      const hidden = broken.filter((err) => err.bucket === bucket).length
      return hidden > 0 ? `${label} (${count}, ${hidden} unreadable)` : `${label} (${count})`
    }
    out(
      {
        // `scope` on a proposal means the *kind* of change (`skill`/`memory`); the
        // store it lives in had no name in this payload at all, so a script
        // filtering proposals by `scope === 'user'` silently matched nothing — the
        // exact confusion this kernel's own code hit once. `storeScope` is the
        // unambiguous one, and every `scope` field below keeps its old meaning.
        storeScope: scope,
        pending,
        merged,
        rejected,
        rolledBack,
        elsewhere,
        notes,
        // `bucket` makes the count attributable: "rejected (0)" while a file sits
        // in rejected/ is only understandable next to the bucket it could not be
        // read from.
        unreadable: broken.map((err) => ({
          file: err.file,
          bucket: err.bucket ?? null,
          message: err.message,
        })),
      },
      flags.json,
      [
        heading('pending', pending.length),
        ...pending.map((p) => {
          // `high` alone sends the reviewer into every file to find out whether
          // this is routine (`replay-missing`) or serious (evidence citing a
          // session nobody saw). The reason is one short field; put it here.
          // The batch index is where a reviewer decides what to open, so the
          // two facts that say "this run is not an independent measurement" have
          // to be visible here and not only in `show`: a body measured by more
          // than one card. `selection` was computed when the proposal was filed
          // — the list says so rather than re-reading every run file per row,
          // and `accept` re-hydrates before deciding.
          const measured = Number(p.replay?.selection?.cards ?? 0)
          const vStatus = p.scope === 'skill' ? verificationStatusOf(p) : null
          const tags = [
            ...(Array.isArray(p.escalate) ? p.escalate : []),
            ...(measured > 1 ? [`measured-by-${measured}-cards`] : []),
          ]
          const replayTag = tags.some((tag) => /^(?:measured-by-|replay-|run-selected|run-history|card-copy)/.test(String(tag)))
          if (vStatus && !vStatus.verified && !replayTag) tags.push('unverified')
          const why = tags.length > 0 ? `  [${tags.join(' ')}]` : ''
          // `claim` is agent-written and can carry a newline; `proposal list` is the
          // human gate's index, where a forged line reads as kernel output.
          return `  ${p.id}  ${String(p.risk ?? '?').padEnd(4)}  ${p.scope}/${p.action}  ${p.target}  ${oneLine(p.claim)}${why}`
        }),
        '',
        heading('merged', merged.length),
        ...merged.map((p) => `  ${p.id}  ${p.scope}/${p.action}  ${p.target}`),
        '',
        heading('rejected', rejected.length),
        ...rejected.map((p) => `  ${p.id}  ${p.scope}/${p.action}  ${p.target}  ${p.reason ?? ''}`),
        '',
        heading('rolled_back', rolledBack.length, 'rolled back'),
        ...rolledBack.map((p) => `  ${p.id}  ${p.scope}/${p.action}  ${p.target}`),
        ...(elsewhere.length > 0
          ? ['', `pending in other scopes: ${elsewhere.map((e) => `${e.scope}=${e.count}`).join(', ')}  (add --scope <name> to review them)`]
          : []),
        ...(notes.length > 0 ? ['', ...notes.map((note) => `note: ${note}`)] : []),
        ...(broken.length > 0
          ? [
              '',
              `WARNING — ${broken.length} proposal file(s) could not be read and are not listed:`,
              ...broken.map((err) => `  ${oneLine(err.file)}  (${oneLine(err.message)})`),
            ]
          : []),
      ].join('\n'),
    )
    return
  }

  if (!id) die(`proposal ${action} requires an id`, 2)
  try {
    assertProposalId(id)
  } catch (err) {
    if (err instanceof ValidationError) die(err.message, 2)
    throw err
  }

  if (action === 'show') {
    const buckets = ['pending', 'merged', 'rejected', 'rolled_back']
    const found = buckets
      .flatMap((bucket) => listProposals(scope, bucket, { cwd }).map((proposal) => ({ ...proposal, bucket })))
      .find((proposal) => proposal.id === id)
    if (!found) die(noProposalHere(id, scope, cwd), 2)
    const measured = measuredCommands(scope, found, { cwd })
    // What actually stands behind each cited signal.
    //
    // The gate asks "was this session observed producing this signal", and the
    // answer is a set of layers: the kernel parsed four corrections out of a
    // transcript, and the model typed a fifth. Both make the signal "observed",
    // so a reviewer who wants to know which one this claim leans on has to see
    // the split. It is reported here and not escalated: deciding that a typed
    // observation is weaker evidence is a judgement, and the gate does not make
    // judgements about content.
    const observed = observedSessions(scope, cwd)
    const evidenceProvenance = (Array.isArray(found.evidence) ? found.evidence : []).map((entry) => {
      const counts = observed.observedLayerCounts?.[entry?.session]?.[entry?.signal] ?? {}
      const observedTotal = Object.values(counts).reduce((sum, n) => sum + (Number(n) || 0), 0)
      return {
        session: entry?.session ?? null,
        step: entry?.step ?? null,
        signal: entry?.signal ?? null,
        observed: observedTotal,
        layers: counts,
      }
    })
    const notes = []
    // One thing the kernel *can* tell apart from a real measurement: a card whose
    // two commands are the same string. It measures nothing about the change, and
    // saying so is a fact about the card, not a guess about whether the commands
    // read the artifact.
    if (measured && measured.input !== 'artifact-stdin' && typeof measured.baseline === 'string' && measured.baseline === measured.candidate) {
      notes.push('baseline and candidate are the same command — this run measures nothing about the change')
    }
    // Counted live rather than read back from the proposal: the field stored at
    // `propose` time is a snapshot, and "how many cards measured this body" is
    // exactly the kind of fact a reviewer needs to see as it stands *now*.
    const history = measured ? replayRunHistory(scope, found.replay?.runId, { cwd }) : null
    if (history && history.cards > 1) {
      // `map(oneLine)` would pass the index as `oneLine`'s `max` and truncate
      // the second and third card names to one and two characters.
      const shown = history.otherCards.slice(0, 3).map((card) => oneLine(card)).join(', ')
      const rest = history.otherCards.length > 3 ? `, +${history.otherCards.length - 3} more` : ''
      notes.push(
        `this body was also measured by ${history.otherCards.length === 1 ? 'another card' : `${history.otherCards.length} other cards`} (${shown}${rest}); each card counts as its own measurement, so compare them before trusting this run`,
      )
    }
    const currentReplayPolicyHash =
      typeof config?.__teamState?.replayPolicyHash === 'string' ? config.__teamState.replayPolicyHash : null
    const runReplayPolicyHash =
      typeof found.replay?.replayPolicyHash === 'string' ? found.replay.replayPolicyHash : null
    if (currentReplayPolicyHash && runReplayPolicyHash && currentReplayPolicyHash !== runReplayPolicyHash) {
      notes.push(
        `team replay policy changed since this run was recorded (run ${runReplayPolicyHash.slice(0, 12)} vs current ${currentReplayPolicyHash.slice(0, 12)}); verify isolation and verification requirements before accepting`,
      )
    }
    const verificationRequired = found.scope === 'skill' ? resolveSkillVerification(found, config) : null
    const verificationStatus = verificationStatusOf(found)
    const verificationLine = verificationRequired
      ? `verification required: ${verificationRequired.required}${verificationRequired.ruleIndex !== null ? ` (rule #${verificationRequired.ruleIndex})` : ' (store config)'}`
      : null
    const verificationStatusLine = `verification status: ${verificationStatus.label}`
    const relatedQuery = [
      found.claim,
      found.when,
      ...(Array.isArray(found.aliases) ? found.aliases : []),
      ...(Array.isArray(found.tags) ? found.tags : []),
    ]
      .filter((v) => typeof v === 'string' && v.trim())
      .join(' ')
    const related =
      found.bucket === 'pending' && found.action !== 'retire'
        ? findRelatedAssets(relatedQuery, scope, cwd, {
            limit: 3,
            excludeMemoryId: found.memoryId ?? null,
            excludeSkill: found.scope === 'skill' ? found.target : null,
            excludeClaims: [found.claim],
            config,
          })
        : Array.isArray(found.related)
          ? found.related
          : []
    out(
      {
        bucket: found.bucket,
        storeScope: scope,
        proposal: found,
        ...(measured ? { measured } : {}),
        ...(evidenceProvenance.length > 0 ? { evidenceProvenance } : {}),
        ...(notes.length > 0 ? { notes } : {}),
        ...(verificationRequired ? { verificationRequired } : {}),
        verificationStatus,
        ...(related.length > 0 ? { related } : {}),
      },
      flags.json,
      [
        `${found.id}  ${found.bucket}  ${found.scope}/${found.action}  ${found.target}`,
        // Each bucket now carries the time it was decided; show whichever applies,
        // so "when" never has to be read out of the ledger by hand.
        found.ts
          ? [
              `created: ${found.ts}`,
              found.appliedAt ? `applied: ${found.appliedAt}` : null,
              found.rejectedAt ? `rejected: ${found.rejectedAt}` : null,
              found.rolledBackAt ? `rolled back: ${found.rolledBackAt}` : null,
            ]
              .filter(Boolean)
              .join('  ')
          : null,
        `claim: ${oneLine(found.claim)}`,
        `risk: ${found.risk ?? '?'}${found.escalate?.length ? ` (${found.escalate.join(', ')})` : ''}`,
        verificationLine,
        verificationStatusLine,
        ...(related.length > 0
          ? [
              'related (check for conflicts):',
              ...related.map((item) => `  [${item.scope}/${item.kind}] ${item.id} (score=${item.score}) — ${oneLine(item.text)}`),
            ]
          : []),
        `evidence: ${(found.evidence ?? []).map((entry) => `${oneLine(entry.session)}:${entry.step}:${entry.signal}`).join(', ')}`,
        ...(evidenceProvenance.length > 0
          ? [
              `provenance: ${evidenceProvenance
                .map((entry) => {
                  if (entry.observed === 0) return `${oneLine(entry.signal)} never observed`
                  const split = Object.entries(entry.layers)
                    .map(([layer, n]) => `${layer} ${n}`)
                    .join(', ')
                  return `${oneLine(entry.signal)} seen ${entry.observed}× (${split})`
                })
                .join(' · ')}`,
            ]
          : []),
        `replay: ${found.replay ? JSON.stringify(found.replay) : 'none'}`,
        measured
          ? `measured: baseline \`${oneLine(measured.baseline ?? '(none)', 200)}\`  candidate \`${oneLine(measured.candidate ?? '(none)', 200)}\`` +
            `${measured.task ? `  (card ${oneLine(measured.task)}, ${measured.score ?? '?'}, ${measured.runs ?? '?'} runs)` : ''}`
          : null,
        ...(measured?.input === 'artifact-stdin' ? ['input: distinct artifact snapshots on stdin'] : []),
        ...notes.map((note) => `note: ${note}`),
        found.forced
          ? `forced: yes — overrode ${(found.overrode ?? []).join(', ') || 'nothing recorded'}`
          : null,
        found.patch?.after ? `\n--- patch.after ---\n${previewPatch(found.patch.after)}` : '',
      ]
        .filter(Boolean)
        .join('\n'),
    )
    return
  }

  const release = acquireStoreLock(scope, { cwd })
  try {
    // Auto-recover any incomplete multi-file accept left by a prior crash
    // before mutating proposals (accept, reject, or rollback).
    if (['accept', 'reject', 'rollback'].includes(action)) {
      recoverStoreTx(scope, {
        cwd,
        handlers: {
          rollback(tx) {
            if (tx?.op === 'proposal.accept' && tx.proposalScope === 'skill' && typeof tx.target === 'string') {
              if (tx.previousSkillText === null) {
                if (readSkill(scope, tx.target, { cwd }) !== null) {
                  removeSkill(scope, tx.target, { reason: 'tx:crash-rollback' }, { cwd })
                }
              } else if (typeof tx.previousSkillText === 'string') {
                writeSkill(scope, tx.target, tx.previousSkillText, { reason: 'tx:crash-rollback' }, { cwd })
              }
            }
          },
          rollForward(tx) {
            if (tx?.op === 'proposal.accept' && typeof tx.proposalId === 'string') {
              const meta = {
                ...(tx.settleMeta ?? { reason: 'accepted' }),
                txId: tx.txId,
                eventId: `${tx.txId}:proposal.merged`,
              }
              settleProposalIdempotent(scope, tx.proposalId, 'pending', 'merged', meta, { cwd })
            }
          },
        },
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
      if (decision.settle) moveProposal(scope, id, 'pending', 'rejected', { reason: decision.reason }, { cwd })
      die(decision.message, decision.exit)
    }
    const { risk, overrode: overrideReason } = decision

    let beforeHash = null
    let afterHash = null
    let memoryId = null
    // The body `accept` replaced, kept so a settle that fails can put it back.
    let previousSkill = null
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
      previousSkill = readSkill(scope, proposal.target, { cwd })
      beginStoreTx(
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
        } else {
          const written = writeSkill(scope, proposal.target, text, { reason: `proposal:${id}` }, { cwd })
          beforeHash = written.before
          afterHash = written.after
          wroteSkill = true
        }
      } catch (err) {
        finishStoreTx(scope, { cwd })
        if (err instanceof ValidationError) {
          // Defence in depth: the judge already refuses an unusable body, so
          // nothing reaches here today. It stays because `writeSkill` guards
          // every writer, and a body that can never be applied must not keep a
          // pending slot — the same reason a refusal the judge settles moves the
          // proposal to `rejected/` before it dies.
          moveProposal(scope, id, 'pending', 'rejected', { reason: err.message }, { cwd })
          die(`${id} rejected: ${err.message}`, 3)
        }
        // A read-only or full store is a normal failure, not a bug: print the
        // cause instead of a stack trace, and say where the proposal stands.
        die(
          `${id} not applied: could not write skill ${proposal.target} (${err.code ?? err.message}). ` +
            `The proposal is still pending; fix the store and re-run.`,
          2,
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
      try {
        if (proposal.action === 'add') {
          const project = proposal.project ?? findProjectRoot(cwd, { home: os.homedir() })
          const entry = appendProposalMemory(scope, proposal, project, { cwd })
          memoryId = entry.id
        } else if (proposal.action === 'amend') {
          const amended = amendMemory(scope, proposal, { cwd })
          if (amended.error) {
            finishStoreTx(scope, { cwd })
            moveProposal(scope, id, 'pending', 'rejected', { reason: amended.error }, { cwd })
            die(`${id} rejected: ${amended.error}`, 3)
          }
          memoryId = amended.id
        } else if (proposal.action === 'retire') {
          const retired = retireMemory(scope, proposal, { cwd })
          if (retired.error) {
            finishStoreTx(scope, { cwd })
            moveProposal(scope, id, 'pending', 'rejected', { reason: retired.error }, { cwd })
            die(`${id} rejected: ${retired.error}`, 3)
          }
          memoryId = retired.id
        } else {
          finishStoreTx(scope, { cwd })
          die(`${id}: unknown memory action: ${proposal.action}`, 3)
        }
      } catch (err) {
        finishStoreTx(scope, { cwd })
        throw err
      }
    }

    const policyHash = typeof config?.__teamState?.policyHash === 'string' ? config.__teamState.policyHash : null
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
      // 目标文件已落盘后，删除源文件或追加账本仍可能失败。此时不得撤销已合并的正文。
      if (settledCopy(scope, id, cwd)?.bucket === 'merged') {
        finishStoreTx(scope, { cwd })
        die(`${id} merged, but cleanup or ledger write failed (${err.code ?? err.message}). Inspect the proposal buckets and ledger.`, 2)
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
        : wroteSkill ? undoSkillWrite(scope, proposal.target, previousSkill, cwd) : 'nothing-to-undo'
      const where = `${id} not settled: the store could not record the merge (${err.code ?? err.message}). `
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
        2,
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
        shown = showVersion(scope, proposal.target, beforeHash, { cwd })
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
      const winner = order.find((other) => readSkill(other, proposal.target, { cwd }))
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
        (memoryRefreshed === null ? '\nRun `nebis export --write` once to expose it to hosts.' : '') +
        (rollbackNote ? `\nWARNING: ${rollbackNote}` : '') +
        (shadowNote ? `\nWARNING: ${shadowNote}` : ''),
    )
    return
    }
    if (action === 'reject') return rejectPendingProposal(scope, id, flags, cwd)
    if (action === 'rollback') return rollbackProposal(scope, id, flags, cwd)
    die(`unknown proposal action: ${action}`, 2)
  } catch (error) {
    if (error instanceof ValidationError || error instanceof StoreRecoveryError) die(error.message, 3)
    throw error
  } finally {
    release()
  }
}

export function cmdPropose(flags, args, cwd) {
  const { scope, config } = resolveContext({ flags, cwd })
  const text = flags.file ? fs.readFileSync(flags.file, 'utf8') : null
  if (!text) die('propose expects --file <path> (a proposal JSON written by the reflecting agent)', 2)

  let proposal
  try {
    proposal = JSON.parse(text)
  } catch (err) {
    die(`proposal file is not valid JSON: ${err.message}`, 2)
  }

  try {
    assertProposalShape(proposal)
  } catch (err) {
    if (err instanceof ValidationError) die(err.message, 3)
    throw err
  }

  // The kernel refuses every preset change at accept, so filing one only
  // creates a pending entry that can never be merged — and it occupies a slot
  // in MAX_PROPOSALS_PER_BATCH while it waits.
  if (proposal.scope === 'preset') {
    die(
      'the kernel never applies preset changes: edit the profile yourself and do not file a proposal',
      3,
    )
  }

  // `config` is an action the schema allows and the kernel never applies: the
  // memory branch of `accept` handles add/amend/retire and dies on anything
  // else. A filed one therefore held a pending slot for ever — the same
  // deadlock the preset refusal above exists to prevent, reached by another
  // route. Refused with the same shape rather than left to fail at accept,
  // because `--force` cannot clear it either.
  if (proposal.action === 'config') {
    die(
      'the kernel never applies a config change: edit config.json yourself, or file a memory add/amend/retire',
      3,
    )
  }

  if (touchesProtected(proposal, { cwd })) {
    die('rule-tampering: proposals may not modify risk rules, thresholds or budgets', 3)
  }

  // Same rule as `record`: the kernel knows which repository it is in; a
  // proposal does not get to name a different one.
  delete proposal.project
  hydrateReplay(scope, proposal, { cwd, strict: true })

  let existing = null
  if (proposal.scope === 'skill') {
    try {
      assertProposalSkillName(proposal.target)
    } catch (err) {
      if (err instanceof ValidationError) die(err.message, 3)
      throw err
    }
    existing = readSkill(scope, proposal.target, { cwd })
    const inherited = existing ? null : inheritedSkill(scope, proposal.target, cwd)
    if (proposal.action === 'amend' && !existing) {
      die(
        inherited
          ? `amend target is a ${inherited.scope}-scope skill, not ${scope}: re-run with --scope ${inherited.scope}`
          : `amend target does not exist: ${proposal.target}`,
        3,
      )
    }
    if (proposal.action === 'add' && existing) proposal.action = 'amend'
    proposal.baseHash = existing ? existing.hash.slice(0, 12) : null
    // Shadowing is allowed — a project may legitimately override a user skill —
    // but it must be a decision, not an accident of scope resolution.
    proposal.shadows = inherited ? { scope: inherited.scope, hash: inherited.hash } : null
  } else if (proposal.scope === 'memory') {
    if (proposal.action === 'amend' || proposal.action === 'retire') {
      if (typeof proposal.memoryId !== 'string' || proposal.memoryId === '') {
        die(`${proposal.action} needs memoryId (the id of a merged memory entry)`, 3)
      }
      const target = readMemory(scope, { cwd }).find(
        (entry) => entry && entry.id === proposal.memoryId && entry.status === 'merged',
      )
      if (!target) die(`memory entry not found or not merged: ${proposal.memoryId}`, 3)
      proposal.baseHash = memoryHash(target)
    } else if (proposal.action === 'add') {
      delete proposal.memoryId
      applyMemoryHistory(proposal, readMemory(scope, { cwd }))
    }
  }

  applyRejectionHistory(proposal, config, listProposals(scope, 'rejected', { cwd }))

  const release = acquireStoreLock(scope, { cwd })
  try {
  try {
    assertNoPendingStoreTx(scope, { cwd })
  } catch (err) {
    if (err instanceof StoreRecoveryError) die(err.message, 3)
    throw err
  }
  const settled = settledCopy(scope, proposal.id, cwd)
  if (settled) {
    die(`${proposal.id} was already ${settled.bucket}; proposal ids are not reusable`, 3)
  }

  const pending = listProposals(scope, 'pending', { cwd })
  if (pending.some((row) => row.id === proposal.id) ||
      (proposal.scope === 'memory' && memoryWrites(readMemory(scope, { cwd }), proposal.id).length)) {
    die(`${proposal.id} already exists in pending proposals or memory history. Choose another id.`, 3)
  }
  checkProposalLimit(config, pending.length, 1)

  const usage = proposalUsage(scope, proposal, cwd, config)
  let risk
  try {
    risk = classify(proposal, config, usage, { cwd })
  } catch (err) {
    if (err instanceof RiskError) die(err.message, 3)
    throw err
  }

  const relatedQuery = [
    proposal.claim,
    proposal.when,
    ...(Array.isArray(proposal.aliases) ? proposal.aliases : []),
    ...(Array.isArray(proposal.tags) ? proposal.tags : []),
  ]
    .filter((v) => typeof v === 'string' && v.trim())
    .join(' ')
  const related =
    proposal.action !== 'retire'
      ? findRelatedAssets(relatedQuery, scope, cwd, {
          limit: 3,
          excludeMemoryId: proposal.memoryId ?? null,
          excludeSkill: proposal.scope === 'skill' ? proposal.target : null,
          excludeClaims: [proposal.claim],
          config,
        })
      : []

  const saved = writeProposal(
    scope,
    { ...proposal, risk: risk.risk, escalate: risk.escalate, ...(related.length > 0 ? { related } : {}) },
    { cwd },
  )
  // `storeScope`, so the payload never leaves the reader guessing whether `scope`
  // is the kind of change or the store. `scope` keeps its documented meaning.
  const lines = [`${saved.id}  ${saved.risk}  ${saved.scope}/${saved.action}  ${saved.target}`]
  if (related.length > 0) {
    lines.push('related (check for conflicts):')
    for (const item of related) {
      lines.push(`  [${item.scope}/${item.kind}] ${item.id} (score=${item.score}) — ${oneLine(item.text)}`)
    }
  }
  out({ ...saved, storeScope: scope }, flags.json, lines.join('\n'))
  } finally {
    release()
  }
}

