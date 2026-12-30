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

export { verificationStatusOf, claimWords, applyMemoryHistory, applyRejectionHistory, checkProposalLimit, noProposalHere, skillFence, judgeProposal, settledCopy, PATCH_PREVIEW_LINES, PATCH_PREVIEW_CHARS, previewPatch, replayRunHistory, hydrateReplay, measuredCommands, inheritedSkill } from './proposal-validate.js'
export { acceptAllInteractively } from './proposal-apply.js'
export { cmdPropose } from './proposal-propose.js'

function readLedgerRowsSafe(file: string): Record<string, unknown>[] {
  try {
    return readJsonl<Record<string, unknown>>(file)
  } catch {
    return []
  }
}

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

  if (action === 'list') {
    const broken: StoreError[] = []
    const read = (bucket: string) => listProposals(scope, bucket, { cwd, onError: (err) => broken.push(err) })
    const pending = read('pending')
    const merged = read('merged')
    const rejected = read('rejected')
    const rolledBack = read('rolled_back')
    // One observation snapshot for the whole listing. Re-hydrating each cited
    // run and re-judging each pending proposal is what keeps the index honest:
    // a run that was edited or deleted, or evidence that was modified after
    // filing, changes `riskNow`/`vetoes`/`evidenceStatus` here before `accept`
    // refuses it.
    const observed = observedSessions(scope, cwd)
    const memoryRows = readMemory(scope, { cwd, onError: () => {} })
    const memoryById = new Map(memoryRows.map((entry) => [entry.id, entry]))
    const riskNowOf = (proposal: Record<string, unknown>): string => {
      try {
        // The same usage `accept` computes, including the skill description
        // budget; classifying without it showed low risk for a proposal the
        // gate would refuse as over budget.
        const usage = proposalUsage(scope, proposal, cwd, config, observed)
        return classify(proposal as never, config, usage, { cwd, storeScope: scope }).risk
      } catch {
        return 'critical'
      }
    }
    const reviewView = (proposal: StoredProposal, bucket: string) => {
      const view = structuredClone(proposal) as StoredProposal
      const replayRun = hydrateReplay(scope, view, { cwd, config, merged: bucket === 'merged' })
      const liveState = bucket === 'merged'
        ? mergedLiveState(scope, proposal, { cwd, memory: memoryById })
        : undefined
      const liveHash = bucket === 'merged' && proposal.scope === 'skill'
        ? (readSkill(scope, proposal.target, { cwd })?.hash.slice(0, 12) ?? null)
        : null
      const evidenceState = evidenceStatusOf(view, observed, { proposalScope: scope, cwd })
      const verificationStatus = verificationStatusOf(view, {
        replayRun,
        observed,
        cwd,
        bucket,
        storeScope: scope,
        ...(liveState ? { liveState } : {}),
      })
      let riskNow = riskNowOf(view)
      const vetoes: Array<{ type: string; code: string; category: string; reason: string }> = []
      let wouldMerge: boolean | undefined
      if (bucket === 'pending') {
        try {
          const decision = judgeProposal(scope, structuredClone(view), {
            cwd,
            config,
            usage: observed,
            memory: memoryRows,
          })
          wouldMerge = decision.merge
          if (decision.merge) riskNow = decision.risk.risk
          else vetoes.push({ type: decision.type, code: decision.code, category: decision.category, reason: decision.reason })
        } catch {
          /* a preview that cannot judge stays unverified; show reports the error */
          wouldMerge = false
        }
      }
      return {
        ...proposal,
        replay: view.replay ?? proposal.replay,
        riskAtPropose: proposal.risk ?? null,
        riskNow,
        vetoes,
        wouldRefuse: bucket === 'pending' && vetoes.length > 0,
        runMissing: Boolean(verificationStatus.runMissing === true ||
          (view.replay && (view.replay as { runMissing?: unknown }).runMissing === true)),
        ...(wouldMerge !== undefined ? { wouldMerge } : {}),
        evidenceStatus: evidenceState.status,
        evidenceIncomplete: evidenceState.incomplete,
        evidenceLegacy: evidenceState.legacy,
        ...(liveState ? { liveState, liveHash, superseded: liveState !== 'live' } : {}),
        ...(view.replay && (view.replay as { runMissing?: unknown }).runMissing === true ? { replayRunMissing: true } : {}),
        verificationStatus,
        knowledgeState: projectKnowledgeState('proposal', proposal, {
          bucket,
          verification: verificationStatus,
          evidenceStatus: evidenceState.status,
          evidenceIncomplete: evidenceState.incomplete,
          evidenceLegacy: evidenceState.legacy,
        }),
      }
    }
    const withKnowledgeState = (items: StoredProposal[], bucket: string) =>
      items.map((proposal) => reviewView(proposal, bucket))
    const pendingOut = withKnowledgeState(pending, 'pending')
    const mergedOut = withKnowledgeState(merged, 'merged')
    const rejectedOut = withKnowledgeState(rejected, 'rejected')
    const rolledBackOut = withKnowledgeState(rolledBack, 'rolled_back')
    const knowledgeStates = summarizeKnowledgeStates(
      [...pendingOut, ...mergedOut, ...rejectedOut, ...rolledBackOut].map((proposal) => proposal.knowledgeState),
    )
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
    const heading = (bucket: string, count: number, label: string = bucket) => {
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
        pending: pendingOut,
        merged: mergedOut,
        rejected: rejectedOut,
        rolledBack: rolledBackOut,
        knowledgeStates,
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
        ...pendingOut.map((p) => {
          // `high` alone sends the reviewer into every file to find out whether
          // this is routine (`replay-missing`) or serious (evidence citing a
          // session nobody saw). The reason is one short field; put it here.
          // The batch index is where a reviewer decides what to open, so the
          // two facts that say "this run is not an independent measurement" have
          // to be visible here and not only in `show`: a body measured by more
          // than one card. `selection` was computed when the proposal was filed
          // — the list says so rather than re-reading every run file per row,
          // and `accept` re-hydrates before deciding.
          const replayMeta = p.replay as { selection?: { cards?: unknown } } | null | undefined
          const measured = Number(replayMeta?.selection?.cards ?? 0)
          const vStatus = p.scope === 'skill' ? p.verificationStatus : null
          const tags: unknown[] = [
            ...(Array.isArray(p.escalate) ? p.escalate : []),
            ...(p.riskNow && p.riskNow !== p.risk ? [`risk-now:${p.riskNow}`] : []),
            ...(p.evidenceIncomplete ? [`evidence:${p.evidenceStatus}`] : []),
            ...(p.replayRunMissing ? ['replay-run-missing'] : []),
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
        ...mergedOut.map((p) => {
          const tags = [
            ...(p.superseded ? [`superseded:${p.liveState}`] : []),
            ...(p.evidenceIncomplete ? [`evidence:${p.evidenceStatus}`] : []),
            ...(p.replayRunMissing ? ['replay-run-missing'] : []),
            ...(p.verificationStatus && !p.verificationStatus.verified ? ['unverified'] : []),
          ]
          const why = tags.length > 0 ? `  [${tags.join(' ')}]` : ''
          return `  ${p.id}  ${p.scope}/${p.action}  ${p.target}${why}`
        }),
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

  if (action === 'verify') {
    const buckets = ['pending', 'merged', 'rejected', 'rolled_back']
    const found = buckets
      .flatMap((bucket) => listProposals(scope, bucket, { cwd }).map((proposal): StoredProposal & { bucket: string } => ({ ...proposal, bucket })))
      .find((proposal) => proposal.id === id)
    if (!found) die(noProposalHere(id, scope, cwd), 2)
    const ledger = readLedgerRowsSafe(layout(scope, { cwd }).ledger)
    const events = ledger.filter(
      (row) => row && row.id === id && typeof row.event === 'string' &&
        row.event.startsWith('proposal') && typeof row.proposalDigest === 'string',
    )
    const last = events.length > 0 ? events[events.length - 1] : null
    // `bucket` is added for this lookup and is not part of the proposal file;
    // the digest must be computed over the stored record only.
    const { bucket: foundBucket, ...storedProposal } = found as unknown as Record<string, unknown>
    const computed = proposalDigestOf(storedProposal)
    const ledgerDigest = typeof last?.proposalDigest === 'string' ? last.proposalDigest : null
    const status = ledgerDigest === null ? 'legacy' : ledgerDigest === computed ? 'ok' : 'mismatch'
    const snapshot = Array.isArray(found.evidenceSnapshot) ? evidenceDigestOf(found.evidenceSnapshot as never) : null
    const observed = observedSessions(scope, cwd)
    const liveResolutions = resolveEvidence(storedProposal, observed, { proposalScope: scope, cwd })
    const recordDigestTampered = liveResolutions.some(
      (entry) =>
        entry.reason === 'record-digest-mismatch' ||
        entry.reason === 'auth-invalid' ||
        entry.reason === 'auth-unsigned' ||
        entry.reason === 'auth-unverifiable',
    )
    const evidenceStatus = snapshot === null
      ? 'legacy'
      : recordDigestTampered
        ? 'mismatch'
        : typeof found.evidenceDigest === 'string' && found.evidenceDigest === snapshot
          ? 'ok'
          : 'mismatch'
    finish(
      {
        id,
        bucket: foundBucket,
        status,
        proposalDigest: computed,
        ledgerDigest,
        evidenceDigest: snapshot,
        evidenceDigestStatus: evidenceStatus,
      },
      flags.json,
      [
        `${id}  ${found.bucket}  proposal digest: ${status}`,
        `computed: ${computed}`,
        `ledger:   ${ledgerDigest ?? '(legacy: no digest recorded)'}`,
        `evidence digest: ${evidenceStatus}`,
      ].join('\n'),
      status === 'mismatch'
        ? { code: 3, error: `${id} proposal digest mismatch: the file changed after the ledger recorded it` }
        : evidenceStatus === 'mismatch'
          ? {
              code: 3,
              error: recordDigestTampered
                ? `${id} evidence record digest mismatch: original queue record was modified`
                : `${id} evidence digest mismatch: evidenceSnapshot does not match evidenceDigest`,
            }
          : {},
    )
    return
  }

  if (action === 'show') {
    const buckets = ['pending', 'merged', 'rejected', 'rolled_back']
    const found = buckets
      .flatMap((bucket) => listProposals(scope, bucket, { cwd }).map((proposal): StoredProposal & { bucket: string } => ({ ...proposal, bucket })))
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
    // Re-read the cited run and re-judge the proposal on a copy: the stored
    // `replay`/`risk` fields are what was true when the proposal was filed, and
    // the review surface must show what is true now (stale body, changed card,
    // missing run, edited evidence).
    const view = structuredClone(found) as StoredProposal & { bucket: string }
    const replayRun = hydrateReplay(scope, view, { cwd, config, merged: found.bucket === 'merged' })
    const memoryRows = found.bucket === 'merged' ? readMemory(scope, { cwd, onError: () => {} }) : []
    const memoryById = new Map(memoryRows.map((entry) => [entry.id, entry]))
    const liveState = found.bucket === 'merged'
      ? mergedLiveState(scope, found, { cwd, memory: memoryById })
      : undefined
    const liveHash = found.bucket === 'merged' && found.scope === 'skill'
      ? (readSkill(scope, found.target, { cwd })?.hash.slice(0, 12) ?? null)
      : null
    const evidenceState = evidenceStatusOf(view, observed, { proposalScope: scope, cwd })
    const evidenceProvenance = resolveEvidence(view, observed, { proposalScope: scope, cwd }).map((resolution) => ({
      ...(resolution.observationId ? { observationId: resolution.observationId } : {}),
      session: resolution.session,
      step: resolution.step,
      signal: resolution.signal,
      observed: resolution.resolved ? resolution.observed : 0,
      layers: resolution.resolved ? resolution.layers : {},
      tier: resolution.resolved ? resolution.tier : 'unseen',
      resolved: resolution.resolved,
      ...(resolution.reason ? { reason: resolution.reason } : {}),
      ...(resolution.project ? { project: resolution.project } : {}),
      ...(resolution.storeScope ? { storeScope: resolution.storeScope } : {}),
      ...(resolution.crossProject ? { crossProject: true } : {}),
      ...(resolution.ambiguous ? { ambiguous: true } : {}),
    }))
    const notes: string[] = []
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
    const teamState = config.__teamState as TeamStateLike | undefined
    const currentReplayPolicyHash =
      typeof teamState?.replayPolicyHash === 'string' ? teamState.replayPolicyHash : null
    const foundReplay = found.replay
    const runReplayPolicyHash =
      typeof foundReplay?.replayPolicyHash === 'string' ? foundReplay.replayPolicyHash : null
    if (currentReplayPolicyHash && runReplayPolicyHash && currentReplayPolicyHash !== runReplayPolicyHash) {
      notes.push(
        `team replay policy changed since this run was recorded (run ${runReplayPolicyHash.slice(0, 12)} vs current ${currentReplayPolicyHash.slice(0, 12)}); verify isolation and verification requirements before accepting`,
      )
    }
    const quarantine = found.quarantine as { reason?: unknown; at?: unknown } | null | undefined
    if (quarantine && typeof quarantine === 'object') {
      notes.push(`auto-merge quarantined (${quarantine.reason ?? 'unknown'} at ${quarantine.at ?? 'unknown'}); review before accepting`)
    }
    const verificationRequired = found.scope === 'skill' ? resolveSkillVerification(found, config) : null
    const verificationStatus = verificationStatusOf(view, {
      replayRun,
      observed,
      cwd,
      bucket: found.bucket,
      storeScope: scope,
      ...(liveState ? { liveState } : {}),
    })
    let decision: ReturnType<typeof judgeProposal> | null = null
    if (found.bucket === 'pending') {
      try {
        decision = judgeProposal(scope, structuredClone(view), { cwd, config, usage: observed, memory: memoryRows })
      } catch {
        decision = null
      }
    }
    const vetoes = decision && !decision.merge
      ? [{ type: decision.type, code: decision.code, category: decision.category, reason: decision.reason }]
      : []
    let riskNow: string
    if (decision?.merge) riskNow = decision.risk.risk
    else {
      try {
        const usage = proposalUsage(scope, view as unknown as Record<string, unknown>, cwd, config, observed)
        riskNow = classify(view as unknown as Record<string, unknown>, config, usage, { cwd, storeScope: scope }).risk
      } catch {
        riskNow = 'critical'
      }
    }
    const superseded = liveState !== undefined && liveState !== 'live'
    const evidenceTrust = summarizeEvidenceTrust(evidenceProvenance, {
      replayVerified: verificationStatus.status === 'verified-replay',
    })
    const knowledgeState = projectKnowledgeState('proposal', view, {
      bucket: found.bucket,
      verification: verificationStatus,
      evidenceStatus: evidenceState.status,
      evidenceIncomplete: evidenceState.incomplete,
      evidenceLegacy: evidenceState.legacy,
    })
    const verificationLabel = `${knowledgeState.verification.level}${knowledgeState.verification.verified ? ' (verified)' : ''}`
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
          ? (found.related as RelatedAsset[])
          : []
    out(
      {
        bucket: found.bucket,
        storeScope: scope,
        proposal: view,
        ...(measured ? { measured } : {}),
        ...(evidenceProvenance.length > 0 ? { evidenceProvenance } : {}),
        evidenceTrust,
        ...(notes.length > 0 ? { notes } : {}),
        ...(verificationRequired ? { verificationRequired } : {}),
        verificationStatus,
        evidenceStatus: evidenceState.status,
        evidenceIncomplete: evidenceState.incomplete,
        evidenceLegacy: evidenceState.legacy,
        riskAtPropose: found.risk ?? null,
        riskNow,
        vetoes,
        wouldRefuse: found.bucket === 'pending' && vetoes.length > 0,
        runMissing: Boolean(verificationStatus.runMissing === true ||
          (view.replay && (view.replay as { runMissing?: unknown }).runMissing === true)),
        ...(decision ? { wouldMerge: decision.merge } : {}),
        ...(liveState ? { liveState, liveHash, superseded } : {}),
        ...(view.replay && (view.replay as { runMissing?: unknown }).runMissing === true ? { replayRunMissing: true } : {}),
        knowledgeState,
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
        `risk now: ${riskNow}${found.risk && found.risk !== riskNow ? ` (at propose: ${found.risk})` : ''}`,
        ...(vetoes.length > 0 ? [`vetoes: ${vetoes.map((veto) => veto.code || veto.reason).join(', ')}`] : []),
        `would refuse: ${found.bucket === 'pending' && vetoes.length > 0 ? 'yes' : 'no'}`,
        `evidence status: ${evidenceState.status}${evidenceState.incomplete ? ' (incomplete)' : ''}`,
        ...(liveState ? [`live: ${liveState}${liveHash ? ` (liveHash ${liveHash})` : ''}${superseded ? ' — superseded' : ''}`] : []),
        verificationLine,
        verificationStatusLine,
        `knowledge state: ${knowledgeState.state} (verification ${verificationLabel})`,
        ...(related.length > 0
          ? [
              'related (check for conflicts):',
              ...related.map((item) => `  [${item.scope}/${item.kind}] ${item.id} (score=${item.score}) — ${oneLine(item.text)}`),
            ]
          : []),
        `evidence: ${((found.evidence ?? []) as Array<{ session?: string; step?: unknown; signal?: string }>).map((entry) => `${oneLine(entry.session)}:${entry.step}:${entry.signal}`).join(', ')}`,
        ...(evidenceProvenance.length > 0
          ? [
              `provenance: ${evidenceProvenance
                .map((entry) => {
                  if (entry.observed === 0) {
                    const why = entry.reason === 'missing'
                      ? `observation ${oneLine(entry.observationId ?? 'unknown')} not in the retained queue`
                      : entry.reason === 'project-mismatch'
                        ? 'observed in another project'
                        : entry.reason === 'ambiguous'
                          ? 'ambiguous observation id'
                          : entry.reason === 'session-mismatch'
                            ? 'observation belongs to another session'
                            : entry.reason === 'signal-mismatch'
                              ? 'observation did not produce this signal'
                              : entry.reason === 'source-mismatch'
                                ? 'observation source does not match'
                                : 'never observed'
                    return `${oneLine(entry.signal)} ${why} [${entry.tier}]`
                  }
                  const split = Object.entries(entry.layers)
                    .map(([layer, n]) => `${layer} ${n}`)
                    .join(', ')
                  return `${oneLine(entry.signal)} seen ${entry.observed}× (${split}) [${entry.tier}]`
                })
                .join(' · ')}`,
            ]
          : []),
        `evidence trust: highest=${evidenceTrust.highest} (${Object.entries(evidenceTrust.counts)
          .filter(([, count]) => count > 0)
          .map(([tier, count]) => `${tier}=${count}`)
          .join(', ') || 'no evidence entries'})`,
        `replay: ${view.replay ? JSON.stringify(view.replay) : 'none'}`,
        measured
          ? `measured: baseline \`${oneLine(measured.baseline ?? '(none)', 200)}\`  candidate \`${oneLine(measured.candidate ?? '(none)', 200)}\`` +
            `${measured.task ? `  (card ${oneLine(measured.task)}, ${measured.score ?? '?'}, ${measured.runs ?? '?'} runs)` : ''}`
          : null,
        ...(measured?.input === 'artifact-stdin' ? ['input: distinct artifact snapshots on stdin'] : []),
        ...notes.map((note) => `note: ${note}`),
        found.forced
          ? `forced: yes — overrode ${((found.overrode ?? []) as unknown[]).join(', ') || 'nothing recorded'}`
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
