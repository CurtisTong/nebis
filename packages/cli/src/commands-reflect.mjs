/**
 * `reflect` command implementation and automatic memory-add merging.
 *
 * The reflection batch lifecycle (`newBatchId`, open/close) and the narrow
 * B1 auto-merge used when `AUTO_MERGE_MEMORY_ADD` is enabled.
 *
 * Extracted from cli.mjs (batch 7b) without behaviour changes.
 */

import fs from 'node:fs'
import os from 'node:os'
import { isLearnable, summarize } from './record.mjs'
import { confidenceWordOf } from './lifecycle.mjs'
import { RiskError, classify, passesGate } from './risk.mjs'
import { findProjectRoot } from './scope.mjs'
import { ValidationError, assertProposalShape } from './validate.mjs'
import { BATCH_ID, acquireStoreLock, appendProposalMemory, closeBatch, layout, listProposals, memoryWrites, moveProposal, proposalsSince, readBatch, readCounter, readMemory, readQueueSince, summarizeBatch, resetCounter, writeBatch } from './store.mjs'
import { nowIso, oneLine } from './util.mjs'
import { die, out, resolveContext } from './cli-core.mjs'
import { applyMemoryHistory } from './proposal.mjs'
import { submissionSkipReason, submitReflection } from './reflect-submit.mjs'
import { repeatedInBatch } from './gaps.mjs'
import { observedSessions } from './views.mjs'
import { observedSessionSet } from './observed.mjs'
import { readStdin } from './cli-stdin.mjs'

/**
 * A new batch id.
 *
 * Time alone recycled an id whenever the clock moved backwards (an NTP
 * correction, a restored VM), and `doctor` de-duplicates pruned verdicts by id —
 * so a recycled id would merge two different batches into one row. The random
 * suffix costs nothing.
 */
export function newBatchId() {
  return `b-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
}

/**
 * B1: adopt a memory `add` without a human only when the kernel can vouch for
 * the evidence itself.
 *
 * Two callers use it with different confidence bars:
 * - `reflect --done` with `AUTO_MERGE_MEMORY_ADD: true` stays narrow and needs
 *   declared and derived `high` confidence.
 * - DSH's automatic `reflect-submit` (`submission.auto`) is the default-on
 *   path; it also adopts low-risk memory `add`s whose declared/derived
 *   confidence reaches `medium`, as long as every cited session is independent
 *   and from a trusted source (`submissionSkipReason`). Declaring more than the
 *   evidence derives is still refused.
 *
 * Both share the rest: only a memory `add` (additive and reversible by
 * `proposal rollback`, unlike an amend or any skill change), a low mechanical
 * risk with no escalations, and every cited session observed in a retained
 * queue.
 *
 * A candidate that fails any condition is left pending and named. Silence would
 * read as "the loop had nothing to do", which is the failure mode this whole
 * project keeps finding; and a skip is still a decision a reviewer can act on.
 *
 * The merge is recorded with `forced: true` / `overrode: ['auto-merge']` — the
 * shape a human override writes — so `audit` lists it with the rule it
 * overrode and `proposal show` says what moved it.
 */
export function autoMergeMemoryAdds(scope, batch, config, cwd, submission = null) {
  const enabled = submission ? submission.auto : config.AUTO_MERGE_MEMORY_ADD === true
  const result = { enabled, merged: [], skipped: [] }
  if (!result.enabled) return result
  const openedAt = Date.parse(batch?.created ?? '')
  if (!Number.isFinite(openedAt)) return result
  const candidates = submission?.candidates ?? listProposals(scope, 'pending', { cwd }).filter((proposal) => {
    const when = Date.parse(proposal?.ts ?? '')
    return Number.isFinite(when) && when >= openedAt && proposal.scope === 'memory' && proposal.action === 'add'
  })
  if (candidates.length === 0) return result

  const usage = submission?.usage ?? observedSessions(scope, cwd)
  const observed = observedSessionSet(usage)
  for (const proposal of candidates) {
    const skip = (reason) => result.skipped.push({ id: proposal.id, reason })
    try {
      assertProposalShape(proposal)
    } catch (err) {
      if (err instanceof ValidationError) {
        skip(`invalid-shape(${oneLine(err.message)})`)
        continue
      }
      throw err
    }
    const declared = proposal.confidence
    if (submission) {
      if (declared !== 'medium' && declared !== 'high') {
        skip('confidence-below-threshold')
        continue
      }
    } else if (declared !== 'high') {
      skip('confidence-not-high')
      continue
    }
    // "The evidence session was observed" is the whole basis for acting without a
    // human. An empty retained queue cannot vouch for anything, so it is not
    // "nothing contradicted the claim" — there is no evidence at all.
    if (observed.size === 0) {
      skip('no-observed-session')
      continue
    }
    const evidence = Array.isArray(proposal.evidence) ? proposal.evidence : []
    const unseen = [
      ...new Set(
        evidence
          .map((entry) => entry?.session)
          .filter((session) => typeof session === 'string' && session !== '' && !observed.has(session)),
      ),
    ]
    if (unseen.length > 0) {
      skip(`evidence-not-observed(${unseen.slice(0, 3).map((session) => oneLine(session)).join(', ')})`)
      continue
    }
    // A declared `high` is the author's own word, and this is the one path with
    // no human between the proposal and the merge. So the evidence has to support
    // `high` on its own terms: four observations with a mechanical signal, or
    // three plus an independent second repository. An attended `accept` may still
    // take a self-declared word, because a person is reading it; an unattended
    // merge may not, because nobody is. Checked after the evidence checks so a
    // claim that invented a session is still reported as inventing one, which is
    // the more specific and more useful reason.
    const blocked = submission && submissionSkipReason(proposal, submission)
    if (blocked) {
      skip(blocked)
      continue
    }
    const derived = confidenceWordOf(proposal)
    if (submission) {
      // The unattended bar for default-on automation is derived `medium`:
      // a mechanical signal or at least two observations, from independent
      // trusted sessions. A `high` declaration still has to be earned.
      if (derived === 'low' || (declared === 'high' && derived !== 'high')) {
        skip(`confidence-not-earned(${derived})`)
        continue
      }
    } else if (derived !== 'high') {
      skip(`confidence-not-earned(${derived})`)
      continue
    }
    let risk
    try {
      const entries = readMemory(scope, { cwd })
      if (memoryWrites(entries, proposal.id).length) {
        skip('interrupted-memory-change')
        continue
      }
      if (!submission) applyMemoryHistory(proposal, entries)
      risk = classify(proposal, config, usage, { cwd })
    } catch (err) {
      if (err instanceof RiskError) {
        skip(`risk-refused(${oneLine(err.message)})`)
        continue
      }
      throw err
    }
    if (risk.risk !== 'low') {
      skip(`risk-${risk.risk}(${risk.escalate.join(', ') || 'rule'})`)
      continue
    }
    const gate = passesGate(proposal, config, null)
    if (!gate.pass) {
      skip(`gate:${gate.reason}`)
      continue
    }
    const project = proposal.project ?? findProjectRoot(cwd, { home: os.homedir() })
    const entry = appendProposalMemory(scope, proposal, project, { cwd })
    moveProposal(
      scope,
      proposal.id,
      'pending',
      'merged',
      {
        reason: 'auto-merged',
        risk: 'low',
        beforeHash: null,
        afterHash: null,
        memoryId: entry.id,
        forced: true,
        overrode: ['auto-merge'],
      },
      { cwd },
    )
    result.merged.push({ id: proposal.id, memoryId: entry.id })
  }
  return result
}

export function cmdReflect(flags, cwd) {
  const { scope, config } = resolveContext({ flags, cwd })
  const release = acquireStoreLock(scope, { cwd })
  try {

  if (flags.done || flags.cancel) {
    const open = readBatch(scope, { cwd })
    if (!open) die('no open reflection batch', 2)
    if (typeof open.id !== 'string' || !BATCH_ID.test(open.id)) {
      if (flags.cancel) {
        fs.unlinkSync(layout(scope, { cwd }).batch)
        out({ closed: true, id: null, reason: 'corrupt' }, flags.json, 'corrupt batch.json removed')
        return
      }
      die('batch.json is corrupt; run `nebis reflect --cancel` to clear it', 2)
    }
    const reason = flags.cancel ? 'cancelled' : 'done'
    // Did this batch produce anything? Every proposal written during its life
    // counts, whichever bucket it ended in — the question is whether the loop
    // turned observations into a decision, not whether a human accepted it.
    const openBatch = readBatch(scope, { cwd })
    const openedAt = Date.parse(openBatch?.created ?? '')
    // One definition of "produced", shared with `report`: what the open batch
    // shows before it is closed is the number `--done` then records. Nothing is
    // listed when the batch's `created` cannot be read — that is the `null`
    // case, and listing first would make a torn proposal file fatal here, where
    // this command used to close the batch with `produced: null`.
    const counted = Number.isFinite(openedAt)
      ? proposalsSince(
          ['pending', 'merged', 'rejected', 'rolled_back'].flatMap((bucket) => listProposals(scope, bucket, { cwd })),
          openedAt,
        )
      : null
    const produced = counted === null ? null : counted.produced
    // B1, after `produced` so the batch's own count is unchanged by what happens
    // next: the merge moves one proposal from pending to merged, and both buckets
    // were already counted. `--cancel` never adopts anything.
    const autoMerge =
      reason === 'done' && !openBatch.submission
        ? autoMergeMemoryAdds(scope, openBatch, config, cwd)
        : { enabled: false, merged: [], skipped: [] }
    const batch = closeBatch(scope, { reason, produced }, { cwd })
    const empty = produced === 0 && reason === 'done'
    const lines = [`${batch.id} closed (${reason})`]
    if (empty) {
      lines.push(
        '',
        `${batch.records?.length ?? 0} record(s) produced no proposal. ` +
          'If they contained nothing learnable that is fine; otherwise the reflection did not do its job.',
      )
    }
    if (autoMerge.enabled) {
      lines.push(
        '',
        `auto-merge (AUTO_MERGE_MEMORY_ADD): ${autoMerge.merged.length} merged, ${autoMerge.skipped.length} skipped`,
      )
      for (const merged of autoMerge.merged) lines.push(`  + ${merged.id}  memory ${merged.memoryId}`)
      for (const skipped of autoMerge.skipped) lines.push(`  - ${skipped.id}  skipped: ${skipped.reason}`)
    }
    out({ closed: true, id: batch.id, reason, produced, autoMerge }, flags.json, lines.join('\n'))
    return
  }

  let batch = readBatch(scope, { cwd })
  if (flags['expect-batch'] !== undefined) {
    if (batch?.id !== flags['expect-batch'] || batch.submission) die('expected reflection batch is not open', 3)
    if (flags['expect-attempt'] !== undefined && (batch.attempts ?? 0) !== Number(flags['expect-attempt'])) {
      die('reflection attempt changed', 3)
    }
  }
  if (batch && (typeof batch.id !== 'string' || !BATCH_ID.test(batch.id))) {
    die('batch.json is corrupt; run `nebis reflect --cancel` to clear it', 2)
  }

  if (!batch) {
    const counter = readCounter(scope, { cwd })
    const sinceMs = new Date(counter.since ?? 0).getTime()
    const since = Number.isFinite(sinceMs) ? sinceMs : 0
    const records = readQueueSince(scope, since, { cwd, onError: () => {} })
    if (!records.some(isLearnable)) {
      out(
        { due: false, reason: 'no-learnable-record', counter: counter.n, records: records.length },
        flags.json,
        `no reflection due (${counter.n} task(s) in window, no S1/S2)`,
      )
      return
    }
    batch = writeBatch(
      scope,
      {
        id: newBatchId(),
        created: nowIso(),
        reason: 'manual',
        since: counter.since ?? null,
        records,
        attempts: 0,
      },
      { cwd },
    )
    resetCounter(scope, { cwd })
  }

  batch.attempts = (batch.attempts ?? 0) + 1
  batch.lastAttempt = nowIso()
  writeBatch(scope, batch, { cwd })

  const snapshot = Array.isArray(batch.records) ? batch.records : []
  const records = flags.compact ? snapshot.filter(isLearnable) : snapshot
  const repeated = flags.compact ? repeatedInBatch(records, scope, cwd) : []
  const text = [
    `reflection batch ${batch.id} — ${records.length}${flags.compact ? `/${snapshot.length}` : ''} record(s), attempt ${batch.attempts}`,
    ...repeated.map((g) => `  repeated ${g.signal} ${g.hash} in ${g.sessions} sessions (${g.tool})`),
    // `summarize` already collapses its own fields; `tool` and `outcome` are
    // interpolated here too, and a record written before that was true can still
    // hold a newline.
    ...records.map(
      (record) =>
        `  ${record.ts}  ${oneLine(record.tool)}  ${oneLine(record.outcome)}  ${summarize(record)}${record.id ? `  id=${oneLine(record.id)}` : ''}`,
    ),
    '',
    'Write the proposals, run `nebis propose --file ...` for each, then `nebis reflect --done`.',
  ].join('\n')
  const result = flags.compact ? { batch: summarizeBatch(batch), repeated } : { batch }
  out({ due: true, ...result, records }, flags.json, text)
  } finally {
    release()
  }
}

/** `reflect-submit` — submit memory drafts from stdin and close the matching batch. */
export async function cmdReflectSubmit(flags, args, cwd) {
  const unsupported = Object.keys(flags).some((key) => flags[key] !== false && !['scope', 'json', 'check', 'locale'].includes(key))
  if (args.length || unsupported) die('unexpected reflect-submit arguments', 2)
  if (flags.check) return out({ supported: true }, flags.json)
  if (!flags.scope || !flags.json) die('reflect-submit requires --scope user|project --json', 2)
  const { scope } = resolveContext({ flags, cwd })
  const text = await readStdin({ maxBytes: 65536 })
  return out(submitReflection(scope, cwd, text, autoMergeMemoryAdds), true)
}
