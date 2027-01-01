import fs from 'node:fs'
import { findRelatedAssets } from './recall.js'
import { RiskError, classify, touchesProtected } from './risk.js'
import { ValidationError, assertProposalShape, assertProposalSkillName } from './validate.js'
import { StoreRecoveryError, acquireStoreLock, assertNoPendingStoreTx, listProposals, memoryHash, memoryWrites, readMemory, readSkill, writeProposal } from './store.js'
import { oneLine } from './util.js'
import { die, out, resolveContext } from './cli-core.js'
import { projectKnowledgeState } from './knowledge-state.js'
import { observedSessions } from './views.js'
import { evidenceDigestOf, evidenceStatusOf, snapshotEvidence } from './evidence-chain.js'
import type { CliFlags } from './types.js'
import type { RiskClassification } from './risk.js'
import {
  applyMemoryHistory,
  applyRejectionHistory,
  checkProposalLimit,
  hydrateReplay,
  inheritedSkill,
  proposalUsage,
  settledCopy,
  verificationStatusOf,
} from './proposal-validate.js'

export function cmdPropose(flags: CliFlags, args: string[], cwd: string): void {
  const { scope, config } = resolveContext({ flags, cwd })
  const text = flags.file ? fs.readFileSync(flags.file, 'utf8') : null
  if (!text) die('propose expects --file <path> (a proposal JSON written by the reflecting agent)', 2)

  let proposal: Record<string, unknown>
  try {
    proposal = JSON.parse(text)
  } catch (err) {
    const failure = err as Error
    die(`proposal file is not valid JSON: ${failure.message}`, 2)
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
  const replayRun = hydrateReplay(scope, proposal, { cwd, strict: true, config })

  let existing = null
  if (proposal.scope === 'skill') {
    try {
      assertProposalSkillName(proposal.target)
    } catch (err) {
      if (err instanceof ValidationError) die(err.message, 3)
      throw err
    }
    existing = readSkill(scope, proposal.target as string, { cwd })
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
      applyMemoryHistory(proposal, readMemory(scope, { cwd }), { nearDuplicates: true })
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
        (proposal.scope === 'memory' && memoryWrites(readMemory(scope, { cwd }), proposal.id as string).length)) {
      die(`${proposal.id} already exists in pending proposals or memory history. Choose another id.`, 3)
    }
    checkProposalLimit(config, pending.length, 1)

    // Freeze what the proposal cites before the gate runs: the queue is
    // retained history, and after `gc` removes a day file the snapshot is the
    // only record of which source/project/row the proposal leaned on.
    const observed = observedSessions(scope, cwd)
    const evidenceSnapshot = snapshotEvidence(proposal, observed, { proposalScope: scope, cwd })
    const evidenceDigest = evidenceDigestOf(evidenceSnapshot)
    const evidenceState = evidenceStatusOf(proposal, observed, { proposalScope: scope, cwd })
    proposal.evidenceSnapshot = evidenceSnapshot
    proposal.evidenceDigest = evidenceDigest
    proposal.evidenceStatusAtPropose = evidenceState.status
    const usage = proposalUsage(scope, proposal, cwd, config, observed)
    let risk: RiskClassification
    try {
      risk = classify(proposal, config, usage, { cwd, storeScope: scope })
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
            excludeMemoryId: (proposal.memoryId ?? null) as string | null,
            excludeSkill: (proposal.scope === 'skill' ? proposal.target : null) as string | null,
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
    const knowledgeState = projectKnowledgeState('proposal', saved, {
      bucket: 'pending',
      verification: verificationStatusOf(saved, { replayRun, observed, cwd, storeScope: scope }),
      evidenceStatus: evidenceState.status,
      evidenceIncomplete: evidenceState.incomplete,
    })
    const lines = [
      `${saved.id}  ${saved.risk}  ${saved.scope}/${saved.action}  ${saved.target}`,
      `state: ${knowledgeState.state} · verification ${knowledgeState.verification.level}${knowledgeState.verification.verified ? ' (verified)' : ''}`,
    ]
    if (related.length > 0) {
      lines.push('related (check for conflicts):')
      for (const item of related) {
        lines.push(`  [${item.scope}/${item.kind}] ${item.id} (score=${item.score}) — ${oneLine(item.text)}`)
      }
    }
    const payload = {
      ...saved,
      storeScope: scope,
      evidenceStatus: evidenceState.status,
      knowledgeState,
    }
    out(payload, flags.json, lines.join('\n'))
  } finally {
    release()
  }
}
