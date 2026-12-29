/**
 * Proposal schema, evidence and replay validation.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { createInterface } from 'node:readline/promises'
import { replayTaskHash, validateReplayTask, verifyReplayContract } from './replay.js'
import { verificationBoundary, verificationEvidenceOf, verificationLevelOf } from './verification-contract.js'
import { findRelatedAssets } from './recall.js'
import { RiskError, classify, passesGate, resolveSkillVerification, runBlocker, touchesProtected } from './risk.js'
import { discoverProjectRoot, findProjectRoot } from './scope.js'
import { ValidationError, assertProposalId, assertProposalShape, assertProposalSkillName } from './validate.js'
import { acquireStoreLock, amendMemory, appendProposalMemory, appliedMemory, memoryWrites, listProposals, listReplayRuns, memoryFence, moveProposal, memoryHash, readMemory, readSkill, removeSkill, showVersion, readReplayRun, readReplayTask, retireMemory, writeProposal, writeSkill } from './store.js'
import { refusalOf } from './refusal.js'
import { exists, oneLine, sha256, today } from './util.js'
import { die, out, resolveContext } from './cli-core.js'
import { observedSessions, pendingInOtherScopes, proposalElsewhere, rollbackMergedProposal, skillDescriptionUsage } from './views.js'
import { MEMORY_SKILL, generateMemorySkill } from './export.js'
import { loadTeam } from './team.js'
import type { RiskClassification, RiskUsageContext } from './risk.js'
import type { RefusalClassification } from './refusal.js'
import type { ReplayRunRecord } from './replay-contract.js'
import type { MemoryProposalInput, MemoryRecord, SkillRead, StoredProposal } from './store.js'
import type { ReplayRun } from './store.js'

export interface VerificationResult {
  status: string
  level: string
  verificationLevel: string
  verified: boolean
  label: string
  boundary: string
  evidence: ReturnType<typeof verificationEvidenceOf>
}

export interface ProposalReplayHistory {
  attempt: number
  total: number
  unreadable: number
  cards: number
  otherCards: string[]
  copies: string[]
}

export interface JudgeRefusal {
  merge: false
  type: string
  settle: boolean
  reason: string
  message: string
  exit: number
  code: string
  category: string
  tone: RefusalClassification['tone']
}

export interface JudgeMerge {
  merge: true
  risk: RiskClassification
  overrode: string[]
  appliedId?: string
  code?: string
}

export type JudgeDecision = JudgeRefusal | JudgeMerge

export interface JudgeOptions {
  cwd: string
  config?: Record<string, unknown>
  force?: boolean
  usage?: unknown
  memory?: readonly MemoryRecord[] | null
}

export interface MeasuredCommands {
  task: string | null
  input?: string
  score: string | null
  runs: number | null
  baseline: string | null
  candidate: string | null
}

export interface InheritedSkill {
  scope: string
  hash: string
}


/**
 * Honest verification status for a proposal: distinguishes rules backed by a
 * verified scripted replay run from text-only before/after pairs or unverified
 * claims so non-scripted rules are never mistaken for script-verified ones.
 *
 * P1-05: the legacy `status`/`level` vocabulary stays for compatibility; the
 * additive `verificationLevel` (L1/L2/L3), `boundary` and `evidence` fields make
 * every claim traceable to its proof level and the run/before-after/evidence it
 * rests on. `verified` is true only when the gate's replay check passed.
 */
function verificationResult(
  proposal: Record<string, unknown> | null | undefined,
  { status, level, verified, label }: { status: string; level: string; verified: boolean; label: string },
): VerificationResult {
  const verificationLevel = verificationLevelOf(status, level)
  return {
    status,
    level,
    verificationLevel,
    verified,
    label,
    boundary: verificationBoundary(verificationLevel),
    evidence: verificationEvidenceOf(proposal),
  }
}

export function verificationStatusOf(proposal: Record<string, unknown> | null | undefined): VerificationResult {
  if (proposal?.action === 'retire') {
    return verificationResult(proposal, { status: 'not-applicable', level: 'not-applicable', verified: true, label: 'retire' })
  }
  if (proposal?.scope === 'skill') {
    const replay = proposal.replay as {
      verdict?: unknown
      stale?: unknown
      verifiable?: unknown
      candidateVerified?: unknown
      taskChanged?: unknown
      contractChanged?: unknown
      selection?: { attempt?: unknown; unreadable?: unknown; copies?: unknown } | null
    } | null | undefined
    const selection = replay?.selection
    const selected =
      Number(selection?.attempt) > 1 ||
      Number(selection?.unreadable) > 0 ||
      (Array.isArray(selection?.copies) && selection.copies.length > 0)
    if (
      !selected &&
      replay?.verdict === 'improved' &&
      replay?.stale !== true &&
      replay?.verifiable !== false &&
      replay?.candidateVerified === true &&
      replay?.taskChanged !== true &&
      replay?.contractChanged !== true &&
      passesGate(proposal, {}, replay as ReplayRunRecord).pass
    ) {
      return verificationResult(proposal, {
        status: 'verified-replay',
        level: 'behavioral',
        verified: true,
        label: 'verified (scripted replay)',
      })
    }
    const beforeAfter = proposal.beforeAfter as { before?: unknown; after?: unknown } | null | undefined
    if (
      !replay &&
      proposal.verification === 'before-after' &&
      typeof beforeAfter?.before === 'string' &&
      typeof beforeAfter?.after === 'string' &&
      beforeAfter.before.trim() &&
      beforeAfter.after.trim()
    ) {
      return verificationResult(proposal, {
        status: 'unverified-before-after',
        level: 'structural',
        verified: false,
        label: 'unverified (before-after only; no check script)',
      })
    }
    return verificationResult(proposal, {
      status: 'unverified',
      level: 'unverified',
      verified: false,
      label: 'unverified (no check script)',
    })
  }
  if (Array.isArray(proposal?.escalate) && proposal.escalate.some((r) => String(r).startsWith('evidence-'))) {
    return verificationResult(proposal, {
      status: 'unverified',
      level: 'unverified',
      verified: false,
      label: 'unverified (no observed/scripted check)',
    })
  }
  // A memory proposal with no evidence[] has no structural material to point at.
  // Calling it "observed evidence only" (L1) was an overclaim for empty claims.
  if (Array.isArray(proposal?.evidence) && proposal.evidence.length > 0) {
    return verificationResult(proposal, {
      status: 'unverified-evidence-only',
      level: 'structural',
      verified: false,
      label: 'unverified (observed evidence only; no check script)',
    })
  }
  return verificationResult(proposal, {
    status: 'unverified',
    level: 'unverified',
    verified: false,
    label: 'unverified (no evidence)',
  })
}

export const claimWords = (value: unknown): string => String(value ?? '').replace(/\s+/g, ' ').trim().toLowerCase()

export function applyMemoryHistory(proposal: Record<string, unknown>, memory: readonly MemoryRecord[]): void {
  proposal.baseHash = null
  // Retiring a claim is a human decision. Re-adding the same words used to
  // come back as a plain low-risk add, so retirement could be undone by the
  // next reflection pass without anyone noticing — the same hole `promote`
  // had with rolled-back claims.
  const wanted = claimWords(proposal.claim)
  const existing = memory.filter((entry) => entry && claimWords(entry.claim) === wanted)
  proposal.revives = existing
    .filter((entry) => entry.status === 'retired' || entry.status === 'rolled_back')
    .map((entry) => ({ id: entry.id, status: entry.status }))
  proposal.duplicates = existing
    .filter((entry) => entry.status === 'merged')
    .map((entry) => entry.id)
}

export function applyRejectionHistory(
  proposal: Record<string, unknown>,
  config: Record<string, unknown>,
  rejected: readonly StoredProposal[],
): void {
  // A target that keeps coming back after being rejected is a loop, not an
  // insight. Counting it here puts the number in `proposal list` before anyone
  // re-reads the body; the window is the audit window, because "recently" has to
  // mean the same thing in both places.
  //
  // What counts as "the same thing" depends on the scope. `target` is the skill
  // name for a skill proposal, so it identifies the subject. For memory it is
  // the literal string `memory.jsonl` on every proposal, so counting by target
  // would let three unrelated claims escalate a fourth, brand-new one — and a
  // memory `add` is the one change that is meant to stay additive and low risk.
  // There the claim text is the subject.
  const rejectWindowDays = Number(config.AUTO_MERGE_ROLLBACK_DAYS) > 0 ? Number(config.AUTO_MERGE_ROLLBACK_DAYS) : 7
  const since = Date.now() - rejectWindowDays * 86400000
  const wantedClaim = claimWords(proposal.claim)
  const repeated = rejected.filter((entry) => {
    if (!entry || entry.scope !== proposal.scope) return false
    if (proposal.scope === 'skill') {
      if (entry.target !== proposal.target) return false
    } else if (claimWords(entry.claim) !== wantedClaim) {
      return false
    }
    const at = Date.parse(entry.rejectedAt ?? entry.ts ?? '')
    return Number.isFinite(at) && at >= since
  })
  if (repeated.length > 0) proposal.repeatRejected = repeated.length
}

export function checkProposalLimit(config: Record<string, unknown>, pending: number, incoming: number): void {
  const configuredMax = Number(config.MAX_PROPOSALS_PER_BATCH)
  const maxProposals = Number.isInteger(configuredMax) && configuredMax > 0 ? configuredMax : 3
  if (pending + incoming > maxProposals) {
    die(`proposal limit reached (${pending}/${maxProposals} pending); review or reject pending proposals first`, 3)
  }
}


/** The "not here" message, with the scope that has it when there is one. */
export function noProposalHere(id: unknown, scope: string, cwd: string): string {
  const other = proposalElsewhere(id, scope, cwd)
  return other
    ? `no proposal ${id} in ${scope} scope; it is ${other.bucket} in ${other.scope} — re-run with --scope ${other.scope}`
    : `no proposal ${id} in ${scope} scope`
}


/**
 * The target-state fences an accepted skill change has to clear.
 *
 * These are not risk rules — `--force` cannot carry them either — because they
 * describe a store that no longer matches the proposal: the body changed under
 * it, the name appeared, or the target it promised to edit is gone. Applying it
 * anyway would overwrite a human's edit or resurrect a deleted skill.
 *
 * One definition, because the judge and the store both need it: `judgeProposal`
 * refuses on it, and `report`/`explain` print that refusal. A preview that
 * re-derived these five checks would eventually disagree with the command it
 * previews, which is the one thing a "would pass now" answer may not do.
 *
 * `currentSkill` is passed in (null when the name is free) rather than read here,
 * so the predicate stays pure and testable.
 */
export function skillFence(proposal: Record<string, unknown>, currentSkill: SkillRead | null): string | null {
  if (proposal?.scope !== 'skill') return null
  const patch = proposal.patch as { after?: unknown } | null | undefined
  if (proposal.action === 'add' && currentSkill) {
    // A body identical to the patch is this proposal's own interrupted apply, not
    // a target a human took meanwhile. Refusing that as `add-over-existing` filed
    // a change that is already live under `rejected/` — finishing it is the only
    // outcome that leaves the record matching the store. Anything else is the
    // fence's job.
    if (patch?.after === currentSkill.text) return null
    return 'add-over-existing: the target now exists; re-propose it as amend'
  }
  if (proposal.action === 'amend' && !currentSkill) {
    return `amend target does not exist: ${proposal.target}`
  }
  if ((proposal.baseHash === null || proposal.baseHash === undefined) && currentSkill) {
    return 'base hash is null but the target exists'
  }
  // The same interrupted apply one action over: an `amend` that wrote its body and
  // died before the settle. The store now holds the patch, so the recorded base
  // hash cannot match — that mismatch is this proposal's own doing, not a human's
  // edit. Without this the change stays live and the record says `rejected`, which
  // is the state the `add` branch above exists to prevent. A body that differs
  // from the patch is still the fence's job.
  if (proposal.action === 'amend' && proposal.baseHash && currentSkill &&
      patch?.after === currentSkill.text) {
    return null
  }
  if (proposal.baseHash) {
    if (!currentSkill) return `base hash ${proposal.baseHash} was recorded but the target is missing`
    if (currentSkill.hash.slice(0, 12) !== proposal.baseHash) {
      return (
        `base hash mismatch: current ${currentSkill.hash.slice(0, 12)} != proposal ${proposal.baseHash}; ` +
        'the skill changed since the proposal'
      )
    }
  }
  return null
}

export function proposalUsage(
  scope: string,
  proposal: Record<string, unknown>,
  cwd: string,
  config: Record<string, unknown>,
  usage: unknown,
): RiskUsageContext {
  const observations = (usage ?? observedSessions(scope, cwd)) as RiskUsageContext
  if (proposal.scope !== 'skill') return observations
  const usageRecord = usage as { skillSources?: unknown } | null | undefined
  const budget = skillDescriptionUsage(scope, cwd, config, { proposal, sources: usageRecord?.skillSources })
  return { ...observations, ...budget }
}

/**
 * What `proposal accept` would decide about one pending proposal, without doing it.
 *
 * The one place the order of checks lives. `accept` calls it and acts on the
 * answer; `report` and `explain` call it and print the answer. A preview that
 * kept its own copy of the sequence would drift from the command it previews —
 * and the panel turns the answer into a button, so a drift is a button that does
 * the opposite of what it says.
 *
 * `{ merge: true, risk, overrode }` — accept would apply the proposal.
 * `{ merge: false, type, settle, reason, message, exit, code, category, tone }`
 * — accept would refuse it:
 *
 *   settle: true   accept moves the proposal to `rejected/` with `reason`. A
 *                  structural rule or a target fence; `--force` cannot reach it.
 *   settle: false  accept leaves the proposal waiting (risk, replay gate).
 *                  `--force` carries it past, and `overrode` then names what
 *                  the human overrode.
 *
 * `reason` is the sentence the kernel stores or prints, `message` the line
 * `accept` dies with and `exit` its code, so neither side re-writes them.
 * `code`/`category`/`tone` are `refusal.mjs`'s names for the refusal — for a
 * settling one they are what `moveProposal` will stamp, because both derive
 * from the same sentence.
 *
 * `report` 共享会话与技能快照，依次计算每份提案生效后的预算。
 * `accept` 则在判定时读取最新快照。
 *
 * Throws what reading the store throws. A caller that must not fail (`report`)
 * catches it and says the kernel could not judge the proposal.
 */

export function judgeProposal(
  scope: string,
  proposal: Record<string, unknown>,
  { cwd, config = {}, force = false, usage = null, memory = null }: JudgeOptions = {} as JudgeOptions,
): JudgeDecision {
  const id = proposal?.id as string
  // `memory` is an optional snapshot a caller that judges many proposals
  // already holds; without it every pending memory proposal re-reads the file.
  const entries: readonly MemoryRecord[] = proposal?.scope === 'memory' && id ? (memory ?? readMemory(scope, { cwd })) : []
  const writes = memoryWrites(entries, id)
  const refuse = (
    type: string,
    settle: boolean,
    reason: string,
    message: string,
    exit: number = 3,
    named: RefusalClassification = refusalOf(reason),
  ): JudgeRefusal => ({
    merge: false,
    type,
    settle: settle && !writes.length,
    reason,
    message,
    exit,
    ...named,
  })
  // 1. Shape. A proposal filed by an older kernel, by hand, or by an agent that
  //    skipped validation is settled here rather than left waiting forever.
  try {
    assertProposalShape(proposal)
  } catch (err) {
    if (!(err instanceof ValidationError)) throw err
    return refuse('rule', true, err.message, `${id} rejected: ${err.message}`)
  }
  if (config?.teamPolicyInvalid === true) {
    return refuse(
      'policy',
      false,
      'team-manifest-invalid(the configured team manifest is invalid)',
      `${id} refused: team-manifest-invalid(the configured team manifest is invalid)`,
    )
  }
  // 2. Hydrate the cited replay run before anything reads `proposal.replay`:
  //    `classify` reads `proposal.replay.verdict`, which only exists after
  //    hydration. Classifying first reported `replay-run-missing` for a proposal
  //    whose run was present and whose real refusal was something else entirely.
  const replayRun = hydrateReplay(scope, proposal, { cwd, strict: false })
  // 3. Structural risk, before the store is consulted: a body that governs its
  //    own review is unusable whatever the store says about its target.
  try {
    classify(proposal, config, {}, { cwd })
  } catch (err) {
    if (!(err instanceof RiskError)) throw err
    return refuse('rule', true, err.message, `${id} rejected: ${err.message}`)
  }
  // 4. The skill's name and the target fence: the store may have moved under the
  //    proposal (the body edited, the name taken, the target deleted).
  let currentSkill: SkillRead | null = null
  if (proposal.scope === 'skill') {
    try {
      assertProposalSkillName(proposal.target)
    } catch (err) {
      if (!(err instanceof ValidationError)) throw err
      return refuse('rule', true, err.message, `${id} rejected: ${err.message}`)
    }
    currentSkill = readSkill(scope, proposal.target as string, { cwd })
    const fence = skillFence(proposal, currentSkill)
    if (fence !== null) return refuse('target', true, fence, `${id} rejected: ${fence}`)
  }
  // 5. Preset changes are never applied, so `--force` must not be a prerequisite
  //    for getting rid of one: free the slot and say why, before the risk gate.
  if (proposal.scope === 'preset') {
    const reason = 'preset-changes-are-never-applied: edit the profile yourself'
    return refuse(
      'rule',
      true,
      reason,
      `${id} rejected: preset changes are never applied by the kernel — edit the profile yourself`,
      4,
    )
  }
  const appliedId = writes.length ? appliedMemory(scope, proposal as MemoryProposalInput, entries, writes) : null
  if (writes.length && !appliedId) {
    const reason = 'cannot verify interrupted memory change'
    return refuse('target', false, reason, `${id}: ${reason}. Inspect memory.jsonl before retrying.`)
  }
  // 提案等待期间可能已有相同内容被采纳或退役。仅排除本次已核实的写入。
  if (proposal.scope === 'memory' && proposal.action === 'add') {
    applyMemoryHistory(proposal, entries.filter((row) => row !== writes[0]))
  }
  // 6. 与提交提案时相同，按应用这份补丁后的常驻描述计算预算。
  if (proposal.scope === 'skill' && proposal.action !== 'retire' && config?.teamMode === true) {
    const teamState = config.__teamState as { team?: { usable?: boolean; policies?: string[] } } | null | undefined
    const team = teamState?.team ?? loadTeam({ cwd, config })
    if (team.usable && team.policies?.includes(proposal.target as string)) {
      const shadows = proposal.shadows as Record<string, unknown> | null | undefined
      proposal.shadows = { ...(shadows ?? {}), scope: 'team', mandatory: true }
    }
  }
  const counted = proposalUsage(scope, proposal, cwd, config, usage)
  let risk: RiskClassification
  try {
    risk = classify(proposal, config, counted, { cwd })
  } catch (err) {
    if (!(err instanceof RiskError)) throw err
    return refuse('rule', true, err.message, `${id} rejected: ${err.message}`)
  }
  // 6b. Critical risk is an un-forceable safety boundary (e.g. embedded secrets
  //     or attempting to shadow a mandatory team policy skill).
  if (risk.risk === 'critical') {
    const why = risk.escalate.join(', ') || 'critical-risk'
    return refuse(
      'rule',
      false,
      why,
      `${id} is critical risk (${why}) — cannot be auto-merged or bypassed with --force`,
      3,
      refusalOf(risk.escalate[0] ?? 'critical-risk'),
    )
  }
  // 7. The two a human can wave through. Neither settles the proposal.
  const overrode: string[] = []
  if (risk.risk === 'high') {
    const why = risk.escalate.join(', ') || 'rule'
    if (!force) {
      return refuse(
        'risk',
        false,
        why,
        `${id} is high risk (${why}) — needs a human; re-run with --force after reviewing`,
        3,
        refusalOf(risk.escalate[0] ?? 'high-risk'),
      )
    }
    overrode.push(`risk:${risk.escalate.join('+') || 'rule'}`)
  }
  const gate = passesGate(proposal, config, replayRun)
  if (!gate.pass) {
    if (!force) return refuse('gate', false, gate.reason, `${id} blocked by replay gate: ${gate.reason}`)
    overrode.push(`gate:${gate.reason}`)
  }
  // 8. A memory amend or retire rewrites one named claim. `accept` checks the
  //    fence at the moment it writes, which is after the two a human can wave
  //    through — so it belongs here, after them, and not among the structural
  //    refusals above. Reading it does not change the answer for a proposal
  //    nobody forces: the risk table already made every amend and retire high.
  if (!appliedId && proposal.scope === 'memory' && (proposal.action === 'amend' || proposal.action === 'retire')) {
    const fence = memoryFence(proposal, entries)
    if (fence.error !== null) return refuse('target', true, fence.error, `${id} rejected: ${fence.error}`)
  }
  return { merge: true, risk, overrode, ...(appliedId ? { appliedId } : {}) }
}

export function settledCopy(scope: string, id: unknown, cwd: string): { bucket: string; proposal: StoredProposal } | null {
  for (const bucket of ['merged', 'rolled_back', 'rejected']) {
    const found = listProposals(scope, bucket, { cwd }).find((proposal) => proposal?.id === id)
    if (found) return { bucket, proposal: found }
  }
  return null
}

// A skill body may be up to 256 KiB. Printing all of it in a terminal buries
// the review it is meant to support; `--json` still carries the whole thing.
export const PATCH_PREVIEW_LINES = 40

export const PATCH_PREVIEW_CHARS = 4000


export function previewPatch(text: string): string {
  const lines = text.split('\n')
  if (lines.length <= PATCH_PREVIEW_LINES && text.length <= PATCH_PREVIEW_CHARS) return text
  const shown = lines.slice(0, PATCH_PREVIEW_LINES).join('\n').slice(0, PATCH_PREVIEW_CHARS)
  // Count what was actually cut: the limit can bite on characters inside the
  // first line, so subtracting the line budget would report a negative number.
  const shownLines = shown.split('\n').length
  const restLines = Math.max(0, lines.length - shownLines)
  return (
    `${shown}\n[... ${restLines} more line(s) and ` +
    `${Math.max(0, text.length - shown.length)} character(s); use --json for the full body]`
  )
}


/**
 * How many usable runs of the same measurement precede the cited one.
 *
 * A proposal cites one run; the gate checks that the run measured this body and
 * improved. Nothing in that asks how many runs the author had to take before one
 * improved — and each attempt raises the chance that a null effect produces the
 * one result the gate admits. Running the same measurement again is a *selection*
 * once you cite the later run, so the second one is escalated to a human rather
 * than merged silently.
 *
 * A measurement is identified by the card **id**, the candidate body and the
 * baseline body — not by the card's text. `taskHash` was tried and it is not an
 * identity: adding a comment field to a card changes the hash without changing
 * what runs, so a one-field edit reset the attempt count and the guard only ever
 * caught accidents. Editing a card keeps it the same card; writing a *new* card
 * is what starts a new measurement, and a new card is a new file in a directory
 * the store tracks.
 *
 * `cards`/`otherCards` count the *other* cards that measured this same body. They
 * are reported, never escalated: two cards for one body is also how a team
 * measures two aspects of the same change, and a reviewer can tell the two apart
 * by reading the cards.
 *
 * `environmentHash` is deliberately excluded from the identity — it hashes
 * `PATH`, so a card could reset its own attempt count by changing an environment
 * variable. Runs whose commands never ran are not measurements and do not count:
 * re-running after a broken invocation is not a second attempt at the same
 * measurement.
 */
export function replayRunHistory(scope: string, citedId: unknown, { cwd }: { cwd?: string } = {}): ProposalReplayHistory {
  let unreadable = 0
  const runs = listReplayRuns(scope, { cwd, onError: () => { unreadable += 1 } })
  const cited = runs.find((entry) => entry?.id === citedId)
  if (!cited) return { attempt: 1, total: 0, unreadable, cards: 0, otherCards: [], copies: [] }
  const named = (value: unknown): string => (typeof value === 'string' && value !== '' ? value : 'none')
  const bodyKey = (entry: ReplayRun): string => `${named(entry.candidateHash)}:${named(entry.targetHash)}`
  const cardOf = (entry: ReplayRun): string => named(entry.task)
  const usable = runs.filter((entry) => runBlocker(entry) === null)
  const sameBody = usable.filter((entry) => bodyKey(entry) === bodyKey(cited))
  const sameCard = sameBody
    .filter((entry) => cardOf(entry) === cardOf(cited))
    .sort((a, b) => String(a.finished ?? a.started ?? a.id).localeCompare(String(b.finished ?? b.started ?? a.id)))
  const index = sameCard.findIndex((entry) => entry.id === citedId)
  const cards = [...new Set(sameBody.map(cardOf))].sort()
  // The same measurement under a second name. The group key is the card id, so
  // writing a *new* card file resets the attempt count — and an agent that wants
  // a run that improved can copy its own card and get attempt 1 back. What that
  // cannot hide is that both cards ran the *same commands*: a definition is the
  // two commands, the score, the sample size, the executor and the cwds, all of
  // which the run already records. Two cards with one definition on one body are
  // the same measurement whatever they are called.
  //
  // A team measuring two aspects of one change gives the two cards different
  // commands, so this does not fire on that. Legacy runs (no `candidateHash`)
  // are excluded: `none:none` would group unrelated old measurements together.
  const definitionKey = (entry: ReplayRun): string =>
    JSON.stringify([
      entry.baseline?.cmd ?? null,
      entry.candidate?.cmd ?? null,
      entry.score ?? null,
      entry.runs ?? null,
      entry.executor?.type ?? null,
      entry.executor?.image ?? null,
      entry.baseline?.cwd ?? null,
      entry.candidate?.cwd ?? null,
    ])
  const copies = cited.candidateHash
    ? [...new Set(sameBody.filter((entry) => definitionKey(entry) === definitionKey(cited)).map(cardOf))]
        .filter((card) => card !== cardOf(cited))
        .sort()
    : []
  return {
    attempt: index < 0 ? 1 : index + 1,
    total: sameCard.length,
    unreadable,
    cards: cards.length,
    otherCards: cards.filter((card) => card !== cardOf(cited)),
    copies,
  }
}

export function hydrateReplay(
  scope: string,
  proposal: Record<string, unknown>,
  { cwd, strict = false }: { cwd?: string; strict?: boolean } = {},
): ReplayRunRecord | null {
  const replayMeta = proposal?.replay as { runId?: unknown } | null | undefined
  const runId = replayMeta?.runId
  if (!runId) return null

  let run: ReplayRunRecord | null
  try {
    run = readReplayRun(scope, runId, { cwd })
  } catch (err) {
    if (err instanceof ValidationError) {
      if (strict) die(err.message, 3)
      return null
    }
    throw err
  }
  if (!run) {
    if (strict) die(`replay run not found: ${runId}`, 3)
    return null
  }
  if (proposal.scope === 'skill' && (!run.target || run.target !== proposal.target)) {
    if (strict) die(`replay run ${runId} targets ${run.target ?? 'nothing'}, not ${proposal.target}`, 3)
    return null
  }
  // The run measured a *body*, not a name. Compared against the body the
  // proposal will change — read here rather than from `proposal.baseHash`,
  // because `hydrateReplay` runs before that is computed.
  //
  // Four cases, and only the first two are usable evidence:
  //   run has no `targetHash` key  -> written before the field, unverifiable
  //   hash === current body        -> measured this body (or measured its absence)
  //   hash !== current body        -> stale: the body changed after the run
  //   null and a body exists now   -> the body appeared after the run
  const current = proposal.scope === 'skill' ? readSkill(scope, proposal.target as string, { cwd }) : null
  const currentHash = current ? current.hash.slice(0, 12) : null
  const recordsHash = Object.prototype.hasOwnProperty.call(run, 'targetHash')
  const stale = proposal.scope !== 'skill' || !recordsHash ? null : run.targetHash !== currentHash

  // What the candidate command was pointed at, and what accept is about to
  // write. A run that cannot name its candidate body measured "a candidate",
  // which is not the change under review — `candidateVerified` is `null` then,
  // and the gate refuses it the same way it refuses a stale body. A run written
  // before the field and a card that named no artifact are the same case here:
  // neither can vouch for a body.
  const candidateHash = typeof run.candidateHash === 'string' ? run.candidateHash : null
  const patch = proposal.patch as { after?: unknown } | null | undefined
  const bodyAfter =
    proposal.scope === 'skill' && typeof patch?.after === 'string' ? patch.after : null
  const candidateExpected = bodyAfter === null ? null : sha256(bodyAfter).slice(0, 12)
  const candidateVerified =
    candidateHash === null || candidateExpected === null ? null : candidateHash === candidateExpected

  // The card that produced the numbers, compared with the card on disk now. A
  // run pins the exact commands it executed; editing the card afterwards changes
  // what "this task" means, so the numbers describe a task that no longer exists.
  // `null` means the run predates the field — unverifiable, not changed.
  const taskChanged = (() => {
    if (typeof run.taskHash !== 'string') return null
    let currentTask: ReturnType<typeof readReplayTask> = null
    try {
      currentTask = readReplayTask(scope, run.task, { cwd })
    } catch {
      currentTask = null
    }
    // A deleted card is not a change: the run is the surviving record of it.
    if (currentTask === null) return null
    try {
      return replayTaskHash(validateReplayTask(currentTask, run.task)) !== run.taskHash
    } catch {
      // A card that no longer validates is changed past recognition.
      return true
    }
  })()

  const contractCheck = run.contract ? verifyReplayContract(run, null, cwd) : { ok: true, reason: null }

  proposal.replay = {
    runId,
    // No `cases` key: the runner executes one baseline/candidate pair, and a
    // field fixed at 1 implied a multi-case feature that does not exist.
    runs: run.runs,
    // Carried through so the gate can tell a full-strength run from one that
    // was executed with fewer samples than the card asked for.
    runsRequested: run.runsRequested ?? run.runs,
    runsOverridden: Boolean(run.runsOverridden),
    baseline: run.baseline?.mean ?? 0,
    candidate: run.candidate?.mean ?? 0,
    sigma: run.sigma ?? 0,
    verdict: run.verdict ?? 'not_run',
    // Enough of the run's gate inputs for read-only views (`proposal list/show`)
    // to report the same verified/unverified conclusion as `accept`.
    target: run.target ?? null,
    score: run.score ?? null,
    delta: Number.isFinite(run.delta) ? run.delta : (run.candidate?.mean ?? 0) - (run.baseline?.mean ?? 0),
    ...(Number.isFinite(run.se) ? { se: run.se } : {}),
    ...(Number.isFinite(run.minEffect) ? { minEffect: run.minEffect } : {}),
    warnings: Array.isArray(run.warnings) ? run.warnings : [],
    parseErrors: Number(run.parseErrors ?? 0),
    baselineUnscored: run.baselineUnscored === true,
    ...(run.passes ? { passes: run.passes } : {}),
    ...(typeof run.input === 'string' ? { input: run.input } : {}),
    ...(typeof run.baselineHash === 'string' ? { baselineHash: run.baselineHash } : {}),
    // Which card produced the numbers, and whether it still says the same thing.
    task: typeof run.task === 'string' ? run.task : null,
    taskHash: typeof run.taskHash === 'string' ? run.taskHash : null,
    taskChanged: taskChanged === true,
    ...(run.contract ? { contract: run.contract, contractChanged: !contractCheck.ok, contractReason: contractCheck.reason } : {}),
    // Which attempt of this measurement this run was. Derived here, from the
    // runs the store still holds, so `accept` sees a proposal waiting while more
    // runs appeared; `classify` reads it and never touches the filesystem.
    selection: replayRunHistory(scope, runId, { cwd }),
    // Which executor produced the numbers, so an isolation policy can be applied
    // at `propose` (visible in the list) and again at accept.
    executor: run.executor ?? null,
    executorType: typeof run.executor?.type === 'string' ? run.executor.type : null,
    ...(typeof run.evidence?.policyHash === 'string' ? { policyHash: run.evidence.policyHash } : {}),
    ...(typeof run.evidence?.replayPolicyHash === 'string' ? { replayPolicyHash: run.evidence.replayPolicyHash } : {}),
    // `targetHash` is what the run measured (`null` = no body existed); `stale`
    // is the comparison, and `verifiable` says whether the run recorded enough to
    // make one at all.
    ...(proposal.scope === 'skill'
      ? {
          targetHash: recordsHash ? run.targetHash : null,
          verifiable: recordsHash,
          stale: stale === true,
          candidateHash,
          candidateBound: candidateHash !== null,
          candidateVerified,
          ...(candidateExpected === null ? {} : { candidateExpected }),
        }
      : {}),
  }
  return run
}

/**
 * Replace a proposal's self-reported replay block with the kernel-written run
 * it cites. Strict mode is for `propose` (a cited-but-missing run is a
 * fabrication); accept mode is non-strict so a deleted run becomes a gate
 * failure that --force can still override by a human.
 */
/**
 * The commands a proposal's replay run actually executed.
 *
 * The gate binds a run to a body by hash: `candidateHash === sha256(patch.after)`
 * proves which bytes were on disk when the run started, not that the commands
 * read them. A card whose baseline is `false` and whose candidate is `true`
 * passes an `exit` gate cleanly while measuring nothing at all, and no check the
 * kernel can make tells that apart from a real measurement — the commands are
 * arbitrary programs. So `proposal show` prints them: the reviewer, who can read
 * `false` against `true`, is the control here, not the kernel.
 *
 * Deliberately not a heuristic. "The candidate command mentions the artifact" is
 * neither necessary (a script reads the file without naming it) nor sufficient
 * (a command can name a path and ignore it), so a warning built on it would be
 * noise that reads like a guarantee.
 */
export function measuredCommands(
  scope: string,
  proposal: Record<string, unknown>,
  { cwd }: { cwd?: string } = {},
): MeasuredCommands | null {
  const replayMeta = proposal?.replay as { runId?: unknown } | null | undefined
  const runId = replayMeta?.runId
  if (typeof runId !== 'string' || runId === '') return null
  let run: ReplayRunRecord | null
  try {
    run = readReplayRun(scope, runId, { cwd })
  } catch {
    // A run this proposal cites but the store can no longer read is already
    // reported by the gate; `show` must not fail over a missing detail.
    return null
  }
  if (!run || typeof run !== 'object') return null
  const baselineSide = run.baseline
  const candidateSide = run.candidate
  const baseline = typeof baselineSide?.cmd === 'string' ? baselineSide.cmd : null
  const candidate = typeof candidateSide?.cmd === 'string' ? candidateSide.cmd : null
  if (baseline === null && candidate === null) return null
  return {
    task: typeof run.task === 'string' ? run.task : null,
    ...(run.input === 'artifact-stdin' ? { input: run.input } : {}),
    score: typeof run.score === 'string' ? run.score : null,
    runs: typeof run.runs === 'number' && Number.isInteger(run.runs) ? run.runs : null,
    baseline,
    candidate,
  }
}

/**
 * The same skill name can exist in several scopes. Writes default to one scope,
 * but reads resolve project -> user -> builtin, so a proposal can target a body
 * it cannot see. `add` over an inherited skill silently shadows it; `amend`
 * reports "does not exist" while `nebis skills` lists it.
 */
export function inheritedSkill(scope: string, name: unknown, cwd: string): InheritedSkill | null {
  for (const other of ['project', 'user', 'builtin']) {
    if (other === scope) continue
    const found = readSkill(other, name as string, { cwd })
    if (found) return { scope: other, hash: found.hash.slice(0, 12) }
  }
  return null
}
