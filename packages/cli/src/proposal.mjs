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
import { acquireStoreLock, amendMemory, appendProposalMemory, appliedMemory, memoryWrites, listProposals, listReplayRuns, memoryFence, moveProposal, memoryHash, readMemory, readSkill, removeSkill, showVersion, readReplayRun, readReplayTask, retireMemory, writeProposal, writeSkill } from './store.mjs'
import { refusalOf } from './refusal.mjs'
import { exists, oneLine, sha256, today } from './util.mjs'
import { die, out, resolveContext } from './cli-core.mjs'
import { observedSessions, pendingInOtherScopes, proposalElsewhere, rollbackMergedProposal, skillDescriptionUsage } from './views.mjs'
import { MEMORY_SKILL, generateMemorySkill } from './export.mjs'
import { acceptAllInteractively, acceptProposal, rejectPendingProposal, rollbackProposal } from './proposal-apply.mjs'
import {
  PATCH_PREVIEW_CHARS,
  PATCH_PREVIEW_LINES,
  applyMemoryHistory,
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
    if (action === 'accept') return acceptProposal(scope, id, flags, cwd, config)
    if (action === 'reject') return rejectPendingProposal(scope, id, flags, cwd)
    if (action === 'rollback') return rollbackProposal(scope, id, flags, cwd)
    die(`unknown proposal action: ${action}`, 2)
  } catch (error) {
    if (error instanceof ValidationError) die(error.message, 3)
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

