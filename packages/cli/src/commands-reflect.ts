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
import path from 'node:path'
import { MEMORY_SKILL, applyExport, generateIndexSkill, generateMemorySkill, planExport, selectTargets, targetRoot, tierOf } from './export.js'
import { isLearnable, summarize } from './record.js'
import { activeMemory, confidenceWordOf, isFixture } from './lifecycle.js'
import { detectConflicts } from './conflicts.js'
import { writeJsonAtomic } from './util.js'
import { RiskError, classify, passesGate } from './risk.js'
import { discoverProjectRoot, findProjectRoot } from './scope.js'
import { ValidationError, assertProposalShape } from './validate.js'
import { BATCH_ID, StoreRecoveryError, acquireStoreLock, appendLedger, appendProposalMemory, assertNoPendingStoreTx, beginStoreTx, closeBatch, commitStoreTx, finishStoreTx, layout, listProposals, listSkills, memoryWrites, moveProposal, proposalsSince, readBatch, readCounter, readMemory, readQueueSince, readSkill, summarizeBatch, resetCounter, writeBatch } from './store.js'
import { preflightTeamHostExport } from './skill-admission.js'
import { nowIso, oneLine } from './util.js'
import { die, out, resolveContext } from './cli-core.js'
import { applyMemoryHistory } from './proposal.js'
import { submissionSkipReason, submitReflection } from './reflect-submit.js'
import { repeatedInBatch } from './gaps.js'
import { observedSessions } from './views.js'
import { observedSessionSet } from './observed.js'
import { observedRecordCandidates } from './evidence-chain.js'
import { readStdin } from './cli-stdin.js'
import type { ExportTarget } from './export-links.js'
import type { RiskClassification, RiskProposalLike } from './risk.js'
import type { ResolvedConfig } from './scope.js'
import type { SkillTrustReport } from './skill-trust.js'
import type { BatchRecord, MemoryRecord, StoredProposal } from './store.js'
import type { LoadedTeam } from './team.js'
import type { CliFlags } from './types.js'
import type { AutoMergeResult, MergeSubmission, ReflectionUsage } from './reflect-submit.js'

/** What `autoExportMemory` reports to `reflect --done`. */
interface AutoExportResult {
  attempted: boolean
  exported: boolean
  written: boolean
  links: number
  targets: string[]
  reason: string | null
  blockingReasons?: string[]
  skillTrust?: SkillTrustReport | null
}

/** A conflict document built from one active memory row. */
interface ConflictDoc {
  kind: string
  scope: string
  id: string
  text: string
}

/**
 * A new batch id.
 *
 * Time alone recycled an id whenever the clock moved backwards (an NTP
 * correction, a restored VM), and `doctor` de-duplicates pruned verdicts by id —
 * so a recycled id would merge two different batches into one row. The random
 * suffix costs nothing.
 */
export function newBatchId(): string {
  return `b-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
}

/**
 * B1: adopt a memory `add` without a human only when the kernel can vouch for
 * the evidence itself.
 *
 * Both callers share the same narrow auto-merge bar:
 * - `reflect --done` (when `AUTO_MERGE_MEMORY_ADD` is explicitly set to `true`; defaults to `false`)
 * - DSH's automatic `reflect-submit` (`submission.auto`)
 *
 * Both require:
 * - only a memory `add` (additive and reversible by `proposal rollback`, unlike
 *   an amend or any skill change)
 * - declared and derived confidence at least `medium` (declaring `high` still
 *   requires derived `high`)
 * - low mechanical risk with no escalations
 * - every cited session observed in a retained queue, independent (no duplicate
 *   session citations), from a trusted (`plugin` or `native-hook`) source, and
 *   not backed solely by weak S2 feedback
 *
 * A candidate that fails any condition is left pending and named. Silence would
 * read as "the loop had nothing to do", which is the failure mode this whole
 * project keeps finding; and a skip is still a decision a reviewer can act on.
 *
 * The merge is recorded with `forced: true` / `overrode: ['auto-merge']` — the
 * shape a human override writes — so `audit` lists it with the rule it
 * overrode and `proposal show` says what moved it.
 */
function evidenceSkipReason(proposal: StoredProposal, usage: ReflectionUsage, batch: BatchRecord | null) {
  const evidence = Array.isArray(proposal.evidence) ? proposal.evidence : []
  const batchRecords = Array.isArray(batch?.records) ? batch.records : []
  const sessions = new Set<string>()
  for (const item of evidence) {
    const session = item?.session
    const signal = item?.signal
    const obsId = typeof item?.observationId === 'string' && item.observationId ? item.observationId : null
    if (typeof session !== 'string' || session === 'unknown' || !session.trim() || sessions.has(session)) {
      return 'evidence-not-independent'
    }
    const candidates = obsId ? observedRecordCandidates(usage, obsId) : []
    // A duplicate observation id is ambiguous: auto-merge must not pick one of
    // the two rows and call the evidence trustworthy.
    if (candidates.length > 1) return 'evidence-observation-ambiguous'
    const exact = candidates.length === 1 ? candidates[0] : null
    if (
      exact &&
      typeof usage?.observedProject === 'string' &&
      typeof exact.project === 'string' && exact.project !== '' &&
      exact.project !== usage.observedProject
    ) {
      return 'evidence-project-mismatch'
    }
    if (exact) {
      if (!['plugin', 'native-hook'].includes(exact.source ?? '')) return 'evidence-untrusted-source'
      if (
        signal === 'S2' &&
        !exact.correctionCategories?.explicit &&
        Object.values(exact.correctionCategories ?? {}).some((n) => n > 0)
      ) {
        return 'evidence-correction-weak'
      }
    } else {
      const sources = usage?.observedSources?.[session]?.[signal as string] ?? []
      if (!sources.some((source) => source === 'plugin' || source === 'native-hook')) {
        return 'evidence-untrusted-source'
      }
      if (signal === 'S2') {
        // 无 observationId 时按批次记录逐行检查，避免同会话其他行的 explicit 掩盖弱反馈。
        const hasWeakRow = batchRecords.some(
          (row) =>
            row?.session === session &&
            Array.isArray(row.signals) &&
            row.signals.some(
              (s) =>
                s?.type === 'S2' &&
                !s.categories?.explicit &&
                Object.values(s.categories ?? {}).some((n) => (n as number) > 0),
            ),
        )
        const categories = usage?.observedCategories?.[session]?.S2
        if (hasWeakRow || (categories && !categories.explicit && Object.values(categories).some((n) => n > 0))) {
          return 'evidence-correction-weak'
        }
      }
    }
    sessions.add(session)
  }
  return null
}

function hasMemoryExportConflict(scope: string, targets: ExportTarget[], { cwd, home }: { cwd: string; home: string }) {
  const expected = path.resolve(layout(scope, { cwd, home }).skills, MEMORY_SKILL)
  for (const target of targets) {
    const dest = path.join(targetRoot(target, { scope, cwd, home }), MEMORY_SKILL)
    const stat = fs.lstatSync(dest, { throwIfNoEntry: false })
    if (!stat) continue
    if (!stat.isSymbolicLink()) return true
    try {
      if (path.resolve(path.dirname(dest), fs.readlinkSync(dest)) !== expected) return true
    } catch {
      return true
    }
  }
  return false
}

function autoExportMemory(scope: string, config: ResolvedConfig, cwd: string): AutoExportResult {
  try {
    const home = os.homedir()
    const base = scope === 'project' ? discoverProjectRoot(cwd, { home }) : cwd
    const targets = selectTargets({}, { cwd: base, home })
    if (!targets || targets.length === 0) {
      return { attempted: false, exported: false, written: false, links: 0, targets: [], reason: 'no-targets' }
    }
    const preview = generateMemorySkill(scope, { cwd: base, home, dryRun: true })
    if (preview.error) {
      return { attempted: true, exported: false, written: false, links: 0, targets: [], reason: oneLine(preview.error) }
    }
    if ((preview.dropped ?? 0) > 0 || (preview.truncated ?? 0) > 0) {
      return { attempted: true, exported: false, written: false, links: 0, targets: [], reason: 'memory-truncated' }
    }
    if (preview.wouldRemove) {
      return { attempted: true, exported: false, written: false, links: 0, targets: [], reason: 'needs-review' }
    }
    if (hasMemoryExportConflict(scope, targets, { cwd: base, home })) {
      return { attempted: true, exported: false, written: false, links: 0, targets: [], reason: 'export-conflict' }
    }
    // Team admission gates every scope (including user) when configured, so a
    // revoked/denied team skill is never silently re-exported from a local copy
    // (REVOCATION-001/009). A refusal still records the ledger event.
    const preflight = preflightTeamHostExport({ config, scope, cwd: base, home, source: 'auto-export' })
    if (preflight.applicable && !preflight.blocking.ok) {
      appendLedger(scope, preflight.ledgerRecord, { cwd: base, home })
      return {
        attempted: true,
        exported: false,
        written: false,
        links: 0,
        targets: [],
        reason: 'team-admission-refused',
        blockingReasons: preflight.blocking.blockingReasons,
        skillTrust: preflight.skillTrust,
      }
    }
    const team = preflight.team as LoadedTeam
    const teamSkills = scope === 'project' ? (team.skills ?? []) : []
    const ownNames = new Set(listSkills(scope, { cwd: base, home }))
    const tiers: Record<string, string> = {}
    for (const name of ownNames) {
      const skill = readSkill(scope, name, { cwd: base, home })
      if (skill) tiers[name] = tierOf(skill.text)
    }
    for (const skill of teamSkills) {
      if (tiers[skill.name] === undefined) tiers[skill.name] = tierOf(skill.text)
    }
    const indexPreview = generateIndexSkill(scope, {
      cwd: base,
      home,
      tiers,
      teamSkills: teamSkills.filter((skill) => !ownNames.has(skill.name)),
      dryRun: true,
    })
    if (indexPreview.error || indexPreview.wouldWrite || indexPreview.wouldRemove) {
      return { attempted: true, exported: false, written: false, links: 0, targets: [], reason: 'needs-review' }
    }
    const planOpts = {
      cwd: base,
      home,
      teamSkills,
      teamRoot: team.root ?? null,
      teamRoots: team.roots ?? [],
      tiers,
      revokedSkills: team.revoked ?? [],
    }
    const initialPlans = planExport(scope, targets, planOpts)
    const blocked = initialPlans.some(
      (plan) =>
        plan.action === 'conflict' ||
        plan.action === 'error' ||
        (plan.skill === MEMORY_SKILL && plan.action === 'remove') ||
        (plan.skill !== MEMORY_SKILL && plan.action !== 'unchanged'),
    )
    if (blocked) {
      return { attempted: true, exported: false, written: false, links: 0, targets: [], reason: 'needs-review' }
    }
    if (preflight.applicable) {
      appendLedger(scope, preflight.ledgerRecord, { cwd: base, home })
    }
    const generated = generateMemorySkill(scope, { cwd: base, home, dryRun: false })
    if (generated.error) {
      return { attempted: true, exported: false, written: false, links: 0, targets: [], reason: oneLine(generated.error) }
    }
    const finalPlans = planExport(scope, targets, planOpts).filter((plan) => plan.skill === MEMORY_SKILL)
    if (finalPlans.some((plan) => plan.action !== 'create' && plan.action !== 'unchanged')) {
      return {
        attempted: true,
        exported: false,
        written: Boolean(generated.written),
        links: 0,
        targets: [],
        reason: 'export-conflict',
      }
    }
    let links = 0
    for (const plan of finalPlans) {
      if (plan.action === 'create') {
        const applied = applyExport(plan, { write: true })
        if (!applied.applied || applied.action === 'error' || applied.action === 'conflict') {
          return {
            attempted: true,
            exported: false,
            written: Boolean(generated.written),
            links,
            targets: [],
            reason: 'export-failed',
          }
        }
        links += 1
      }
    }
    return {
      attempted: true,
      exported: true,
      written: Boolean(generated.written),
      links,
      targets: targets.map((target) => target.id),
      reason: null,
    }
  } catch (err) {
    return {
      attempted: true,
      exported: false,
      written: false,
      links: 0,
      targets: [],
      reason: oneLine((err as { message?: unknown } | null | undefined)?.message ?? String(err)),
    }
  }
}

function quarantinePendingProposal(scope: string, proposal: StoredProposal, reason: string, cwd: string) {
  const paths = layout(scope, { cwd })
  const file = path.join(paths.pending, `${proposal.id}.json`)
  if (!fs.existsSync(file)) return false
  const existing = JSON.parse(fs.readFileSync(file, 'utf8'))
  if (existing?.quarantine?.reason === reason) return false
  const at = nowIso()
  const updated = {
    ...existing,
    quarantine: {
      reason,
      at,
      source: 'auto-merge',
    },
  }
  writeJsonAtomic(file, updated, { fsync: true })
  appendLedger(
    scope,
    {
      ts: at,
      scope,
      event: 'proposal:quarantined',
      id: proposal.id,
      reason,
      source: 'auto-merge',
    },
    { cwd },
  )
  return true
}

function activeMemoryConflictKeys(scope: string, proposal: StoredProposal, entries: MemoryRecord[]) {
  const docs: ConflictDoc[] = []
  for (const row of activeMemory(entries)) {
    if (isFixture(row) || typeof row.claim !== 'string' || typeof row.id !== 'string') continue
    docs.push({ kind: 'memory', scope, id: row.id, text: row.claim })
  }
  docs.push({ kind: 'memory', scope, id: proposal.id, text: String(proposal.claim ?? '') })
  const conflicts = detectConflicts(docs).filter((item) =>
    item.sources.some((src) => src.id === proposal.id),
  )
  return [...new Set(conflicts.map((item) => item.key))]
}

export function autoMergeMemoryAdds(
  scope: string,
  batch: BatchRecord,
  config: ResolvedConfig,
  cwd: string,
  submission: MergeSubmission | null = null,
): AutoMergeResult {
  if (config?.teamPolicyInvalid === true) {
    return { enabled: false, merged: [], skipped: [] }
  }
  const teamMode = config?.teamMode === true
  // Team policy wins over both local config and a plugin's `submission.auto`:
  // an invalid or disallowed team policy always disables auto-merge.
  const enabled =
    teamMode && config.AUTO_MERGE_MEMORY_ADD !== true
      ? false
      : submission
        ? submission.auto
        : config.AUTO_MERGE_MEMORY_ADD === true
  const result: AutoMergeResult = { enabled, merged: [], skipped: [] }
  if (!result.enabled) return result
  const openedAt = Date.parse(batch?.created ?? '')
  if (!Number.isFinite(openedAt)) return result
  const allPending = listProposals(scope, 'pending', { cwd })
  const pendingSkills = allPending.filter((proposal) => proposal.scope === 'skill')
  const candidates = submission?.candidates ?? allPending.filter((proposal) => {
    const when = Date.parse(proposal?.ts ?? '')
    return Number.isFinite(when) && when >= openedAt && proposal.scope === 'memory' && proposal.action === 'add'
  })
  if (candidates.length === 0) return result

  const usage = submission?.usage ?? observedSessions(scope, cwd)
  const observed = observedSessionSet(usage)
  for (const proposal of candidates) {
    const skip = (reason: string, { quarantine = false }: { quarantine?: boolean } = {}) => {
      if (quarantine) quarantinePendingProposal(scope, proposal, reason, cwd)
      result.skipped.push({ id: proposal.id, reason })
    }
    try {
      assertProposalShape(proposal)
    } catch (err) {
      if (err instanceof ValidationError) {
        skip(`invalid-shape(${oneLine(err.message)})`)
        continue
      }
      throw err
    }
    if (pendingSkills.length > 0) {
      const ids = pendingSkills.slice(0, 3).map((item) => oneLine(item.id)).join(', ')
      skip(`pending-skill-changes(${ids})`, { quarantine: true })
      continue
    }
    const declared = proposal.confidence
    if (declared !== 'medium' && declared !== 'high') {
      skip('confidence-below-threshold')
      continue
    }
    // "The evidence session was observed" is the whole basis for acting without a
    // human. An empty retained queue cannot vouch for anything, so it is not
    // "nothing contradicted the claim" — there is no evidence at all.
    if (observed.size === 0) {
      skip('no-observed-session', { quarantine: true })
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
      skip(`evidence-not-observed(${unseen.slice(0, 3).map((session) => oneLine(session)).join(', ')})`, { quarantine: true })
      continue
    }
    // A declared confidence is the author's own word, and this is the one path
    // with no human between the proposal and the merge. Every cited session must
    // be independent and backed by a trusted adapter observation, and the
    // evidence must earn at least `medium` (or `high` if `high` was declared).
    // Checked after the evidence checks so a claim that invented a session is
    // still reported as inventing one, which is the more specific reason.
    const blocked = submission
      ? submissionSkipReason(proposal, submission)
      : evidenceSkipReason(proposal, usage, batch)
    if (blocked) {
      skip(blocked, { quarantine: true })
      continue
    }
    const derived = confidenceWordOf(proposal)
    // The unattended bar for default-on automation is derived `medium`:
    // a mechanical signal or at least two observations, from independent
    // trusted sessions. A `high` declaration still has to be earned.
    if (derived === 'low' || (declared === 'high' && derived !== 'high')) {
      skip(`confidence-not-earned(${derived})`, { quarantine: true })
      continue
    }
    let risk: RiskClassification
    try {
      const entries = readMemory(scope, { cwd })
      if (memoryWrites(entries, proposal.id).length) {
        skip('interrupted-memory-change')
        continue
      }
      const conflictKeys = activeMemoryConflictKeys(scope, proposal, entries)
      if (conflictKeys.length > 0) {
        skip(`memory-conflict(${conflictKeys.slice(0, 3).map((key) => oneLine(key)).join(', ')})`, { quarantine: true })
        continue
      }
      if (!submission) applyMemoryHistory(proposal, entries, { nearDuplicates: true })
      // `assertProposalShape` above validated the fields `classify` reads.
      risk = classify(proposal as unknown as RiskProposalLike, config, usage, { cwd, storeScope: scope })
    } catch (err) {
      if (err instanceof RiskError) {
        skip(`risk-refused(${oneLine(err.message)})`, { quarantine: true })
        continue
      }
      throw err
    }
    if (risk.risk !== 'low') {
      skip(`risk-${risk.risk}(${risk.escalate.join(', ') || 'rule'})`, { quarantine: true })
      continue
    }
    const gate = passesGate(proposal, config, null)
    if (!gate.pass) {
      skip(`gate:${gate.reason}`)
      continue
    }
    const project = proposal.project ?? findProjectRoot(cwd, { home: os.homedir() })
    const teamState = config?.__teamState as { policyHash?: unknown } | null | undefined
    const policyHash = typeof teamState?.policyHash === 'string' ? teamState.policyHash : null
    const memTx = beginStoreTx(
      scope,
      {
        op: 'proposal.accept',
        proposalId: proposal.id,
        proposalScope: 'memory',
        target: proposal.target,
        action: proposal.action,
      },
      { cwd },
    )
    let entry: MemoryRecord
    try {
      entry = appendProposalMemory(scope, proposal, project, { cwd, txId: memTx.txId, opSeq: 1 })
    } catch (err) {
      finishStoreTx(scope, { cwd })
      throw err
    }
    const settleMeta = {
      reason: 'auto-merged',
      risk: 'low',
      beforeHash: null,
      afterHash: null,
      memoryId: entry.id,
      ...(policyHash ? { policyHash } : {}),
      forced: true,
      overrode: ['auto-merge'],
    }
    const committedTx = commitStoreTx(
      scope,
      {
        op: 'proposal.accept',
        proposalId: proposal.id,
        proposalScope: 'memory',
        target: proposal.target,
        settleMeta,
      },
      { cwd },
    )
    try {
      moveProposal(
        scope,
        proposal.id,
        'pending',
        'merged',
        {
          ...settleMeta,
          txId: committedTx.txId,
          eventId: `${committedTx.txId}:proposal.merged`,
        },
        { cwd },
      )
      finishStoreTx(scope, { cwd })
    } catch (err) {
      const mergedPath = path.join(layout(scope, { cwd }).merged, `${proposal.id}.json`)
      let mergedLanded = false
      try {
        mergedLanded = fs.statSync(mergedPath).isFile()
      } catch {
        mergedLanded = false
      }
      if (!mergedLanded) {
        finishStoreTx(scope, { cwd })
      }
      throw err
    }
    result.merged.push({ id: proposal.id, memoryId: entry.id })
  }
  return result
}

function guardPendingTx(scope: string, cwd: string) {
  try {
    assertNoPendingStoreTx(scope, { cwd })
  } catch (err) {
    if (err instanceof StoreRecoveryError) die(err.message, 3)
    throw err
  }
}

export function cmdReflect(flags: CliFlags, cwd: string) {
  const { scope, config } = resolveContext({ flags, cwd })
  const release = acquireStoreLock(scope, { cwd })
  try {

  if (flags.done || flags.cancel) {
    guardPendingTx(scope, cwd)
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
    // `open` was just read from the same file; the original code treats a
    // second read as non-null here, so a race still fails the same way.
    const openBatch = readBatch(scope, { cwd })!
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
    // were already counted. `--cancel` never adopts anything, but it still
    // mutates batch state and the ledger, so the pending-tx guard covers both.
    const autoMerge =
      reason === 'done' && !openBatch.submission
        ? autoMergeMemoryAdds(scope, openBatch, config, cwd)
        : { enabled: false, merged: [], skipped: [] }
    const autoExport =
      reason === 'done' && !openBatch.submission && autoMerge.merged.length > 0
        ? autoExportMemory(scope, config, cwd)
        : null
    const batch = closeBatch(scope, { reason, produced }, { cwd })!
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
    if (autoExport) {
      lines.push(
        autoExport.exported
          ? `auto-export (${MEMORY_SKILL}): updated (${autoExport.links} new link(s), targets: ${autoExport.targets.join(', ')})`
          : `auto-export (${MEMORY_SKILL}): skipped (${autoExport.reason}); run \`nebis export --write\` to review`,
      )
    }
    const nextCommand = reason === 'cancelled'
      ? null
      : (produced ?? 0) > 0
        ? `nebis proposal list --scope ${scope}`
        : 'nebis add "<rule>" --draft'
    out({ closed: true, id: batch.id, reason, produced, autoMerge, ...(autoExport ? { autoExport } : {}), nextCommand }, flags.json, lines.join('\n'))
    return
  }

  let batch = readBatch(scope, { cwd })
  if (flags['expect-batch'] !== undefined) {
    if (batch?.id !== flags['expect-batch'] || batch?.submission) die('expected reflection batch is not open', 3)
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
        { due: false, reason: 'no-learnable-record', counter: counter.n, records: records.length, nextCommand: null },
        flags.json,
        `no reflection due (${counter.n} task(s) in window, no S1/S2)`,
      )
      return
    }
    guardPendingTx(scope, cwd)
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

  guardPendingTx(scope, cwd)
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
  const nextCommand = `nebis propose --file <proposal.json> --scope ${scope}`
  out({ due: true, ...result, records, nextCommand }, flags.json, text)
  } finally {
    release()
  }
}

/** `reflect-submit` — submit memory drafts from stdin and close the matching batch. */
export async function cmdReflectSubmit(flags: CliFlags, args: string[], cwd: string) {
  const unsupported = Object.keys(flags).some((key) => flags[key] !== false && !['scope', 'json', 'check', 'locale'].includes(key))
  if (args.length || unsupported) die('unexpected reflect-submit arguments', 2)
  if (flags.check) return out({ supported: true }, flags.json)
  if (!flags.scope || !flags.json) die('reflect-submit requires --scope user|project --json', 2)
  const { scope } = resolveContext({ flags, cwd })
  const text = await readStdin({ maxBytes: 65536 })
  return out(submitReflection(scope, cwd, text, autoMergeMemoryAdds), true)
}
