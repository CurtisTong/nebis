/**
 * Read-only proposal review subcommands (`list`, `show`, `verify`).
 */
import { findRelatedAssets } from './recall.js'
import { classify, resolveSkillVerification, runBlocker } from './risk.js'
import { layout, listProposals, readMemory, readSkill } from './store.js'
import { oneLine, readJsonl, sha256 } from './util.js'
import { die, finish, out } from './cli-core.js'
import { mergedLiveState, observedSessions, pendingInOtherScopes } from './views.js'
import {
  PATCH_PREVIEW_CHARS,
  PATCH_PREVIEW_LINES,
  hydrateReplay,
  judgeProposal,
  measuredCommands,
  noProposalHere,
  previewPatch,
  proposalUsage,
  replayRunHistory,
  verificationStatusOf,
} from './proposal-validate.js'
import { classifyEvidenceTier, summarizeEvidenceTrust } from './evidence-trust.js'
import { projectKnowledgeState, summarizeKnowledgeStates } from './knowledge-state.js'
import { evidenceDigestOf, evidenceStatusOf, proposalDigestOf, resolveEvidence } from './evidence-chain.js'
import type { RelatedAsset } from './recall.js'
import type { TeamStateLike } from './cli-core.js'
import type { CliFlags } from './types.js'
import type { StoreError, StoredProposal } from './store.js'

export function readLedgerRowsSafe(file: string): Record<string, unknown>[] {
  try {
    return readJsonl<Record<string, unknown>>(file)
  } catch {
    return []
  }
}

export function cmdProposalList(
  scope: string,
  config: Record<string, unknown>,
  flags: CliFlags,
  cwd: string,
): void {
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

export function cmdProposalVerify(
  scope: string,
  id: string,
  flags: CliFlags,
  cwd: string,
): void {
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

export function cmdProposalShow(
  scope: string,
  id: string,
  config: Record<string, unknown>,
  flags: CliFlags,
  cwd: string,
): void {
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
