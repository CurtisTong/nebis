/**
 * Verification level contract (P1-05).
 *
 * Two different scales are deliberately kept apart:
 *
 *   - L1 / L2 / L3 describe what a verification claim can prove:
 *       L1 structural material exists (a before/after pair or observed evidence);
 *       L2 behavior was measured on the specified task card or script;
 *       L3 effect was compared against a baseline/control on recorded tasks.
 *   - T0–T3 describe the gate/evidence tier a proposal or promotion source is
 *     checked at: T0 none/human, T1 observed evidence, T2 before-after, T3 replay.
 *
 * T2 is NOT L2 and T3 is NOT L3: T2 maps to L1 material, T3 maps to L2 behavior.
 * L3 has no gate tier and requires a recorded baseline/control effect evaluation.
 * This module is pure data and pure functions: no IO, model or network calls.
 */

import { isBaselineUnscored } from './risk-evidence.js'

export const VERIFICATION_LEVELS = Object.freeze({
  L1: Object.freeze({
    level: 'L1',
    name: 'structural',
    proves: 'Verification material exists: a non-empty before/after pair or observed evidence entries.',
    doesNotProve: 'It was executed, that the check tests the right behavior, or that it improved outcomes.',
    gateTiers: Object.freeze(['T2']),
    boundary: 'L1 structural material only; not behavioral or effect proof',
  }),
  L2: Object.freeze({
    level: 'L2',
    name: 'behavioral',
    proves: 'The candidate passed a kernel-recorded replay on the specified task card and script.',
    doesNotProve: 'General effect, real-task gain, or that the checker cannot be satisfied vacuously.',
    gateTiers: Object.freeze(['T3']),
    boundary: 'L2 behavioral evidence on the specified task card/script; not general effect proof',
  }),
  L3: Object.freeze({
    level: 'L3',
    name: 'effect',
    proves: 'A recorded baseline/control evaluation on declared tasks showed the measured outcome change.',
    doesNotProve: 'Universal correctness, real-host behavior, or benefit on tasks outside the recorded set.',
    gateTiers: Object.freeze([]),
    boundary: 'L3 effect evidence from a recorded baseline/control evaluation; not universal correctness',
  }),
})

export const GATE_TIERS = Object.freeze({
  T0: Object.freeze({
    tier: 'T0',
    name: 'none-or-human',
    requirement: 'No machine-verifiable evidence (human-entered/imported, or no matching proposal).',
    proofLevel: 'unverified',
  }),
  T1: Object.freeze({
    tier: 'T1',
    name: 'observed-evidence',
    requirement: 'Cited session evidence[] observed by the kernel.',
    proofLevel: 'L1',
  }),
  T2: Object.freeze({
    tier: 'T2',
    name: 'before-after',
    requirement: 'A non-empty, distinct beforeAfter pair written by the proposer.',
    proofLevel: 'L1',
  }),
  T3: Object.freeze({
    tier: 'T3',
    name: 'replay',
    requirement: 'A kernel-written replay run bound to the candidate body and task card.',
    proofLevel: 'L2',
  }),
})

/** Map the legacy status/level vocabulary onto the L1–L3 proof labels. */
export function verificationLevelOf(status: any, level: any) {
  if (['L1', 'L2', 'L3', 'unverified', 'not-applicable'].includes(level)) return level
  if (level === 'structural') return 'L1'
  if (level === 'behavioral') return 'L2'
  if (level === 'effect') return 'L3'
  if (level === 'not-applicable' || status === 'not-applicable') return 'not-applicable'
  if (status === 'verified-replay') return 'L2'
  if (status === 'verified-effect') return 'L3'
  if (status === 'unverified-before-after' || status === 'unverified-evidence-only') return 'L1'
  return 'unverified'
}

/** Human-readable boundary for a projected level. */
export function verificationBoundary(level: any) {
  if (level === 'L1') return VERIFICATION_LEVELS.L1.boundary
  if (level === 'L2') return VERIFICATION_LEVELS.L2.boundary
  if (level === 'L3') return VERIFICATION_LEVELS.L3.boundary
  if (level === 'not-applicable') return 'verification not applicable'
  return 'no verification claim'
}

/**
 * A pointer from a verification claim back to the evidence that supports it.
 * It contains identifiers/hashes only, never the before/after body or a raw
 * evidence session transcript.
 */
export function verificationEvidenceOf(proposal: any) {
  if (!proposal || typeof proposal !== 'object') return { kind: 'none' }
  if (proposal.action === 'retire') return { kind: 'not-applicable' }
  const replay = proposal.replay
  if (replay && typeof replay === 'object') {
    return {
      kind: 'replay',
      runId: typeof replay.runId === 'string' ? replay.runId : null,
      taskId: typeof replay.task === 'string' ? replay.task : (typeof replay.taskId === 'string' ? replay.taskId : null),
      verdict: typeof replay.verdict === 'string' ? replay.verdict : null,
      candidateHash: typeof replay.candidateHash === 'string' ? replay.candidateHash : null,
      taskHash: typeof replay.taskHash === 'string' ? replay.taskHash : null,
    }
  }
  if (
    proposal.scope === 'skill' &&
    proposal.verification === 'before-after' &&
    typeof proposal.beforeAfter?.before === 'string' &&
    typeof proposal.beforeAfter?.after === 'string' &&
    proposal.beforeAfter.before.trim() &&
    proposal.beforeAfter.after.trim()
  ) {
    return {
      kind: 'before-after',
      distinct: proposal.beforeAfter.before !== proposal.beforeAfter.after,
    }
  }
  if (Array.isArray(proposal.evidence) && proposal.evidence.length > 0) {
    return { kind: 'observed-evidence', count: proposal.evidence.length }
  }
  return { kind: 'none' }
}

/**
 * L2 overlay for a replay run. A run is evidence about one task card, not an
 * L3 effect claim and not a gate-approved proposal by itself: `verified` is
 * only decided when a proposal cites the run and passes the gate.
 *
 * L2 means the candidate passed the kernel-recorded replay on that card. A
 * `tie` or `regressed` run is still recorded evidence about the card, but it
 * does not show improved behavior, so it stays `unverified` with the run still
 * reachable through `evidence` instead of keeping an L2 label.
 */
export function replayVerificationOf(run: any) {
  const verdict = typeof run?.verdict === 'string' ? run.verdict : null
  const evidence = {
    kind: 'replay-run',
    runId: typeof run?.id === 'string' ? run.id : null,
    taskId: typeof run?.task === 'string' ? run.task : null,
    verdict,
    candidateHash: typeof run?.candidateHash === 'string' ? run.candidateHash : null,
    taskHash: typeof run?.taskHash === 'string' ? run.taskHash : null,
    runs: Number.isInteger(run?.runs) ? run.runs : null,
    score: typeof run?.score === 'string' ? run.score : null,
    // The run's `evidence.level` is the isolation level (local/container/isolated),
    // not a verification level; keep the name explicit here.
    isolation: typeof run?.evidence?.level === 'string' ? run.evidence.level : null,
  }
  const improved = verdict === 'improved' && !isBaselineUnscored(run ?? {})
  if (!improved) {
    return {
      level: 'unverified',
      status: 'unverified',
      scope: 'task-card',
      label: `unverified replay run (verdict: ${verdict ?? 'unknown'}; L2 requires an improved verdict with a measured baseline)`,
      boundary: verificationBoundary('unverified'),
      evidence,
    }
  }
  return {
    level: 'L2',
    status: 'behavioral',
    scope: 'task-card',
    label: 'L2 behavioral evidence on the specified task card (not L3 effect proof)',
    boundary: VERIFICATION_LEVELS.L2.boundary,
    evidence,
  }
}

function notClaimed(reason: any, extra: any = {}) {
  return {
    level: 'not-claimed',
    status: 'not-claimed',
    verified: false,
    reason,
    boundary: 'no L3 effect claim',
    ...extra,
  }
}

function hasNumericStats(value: any) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) &&
    Object.values(value).some((entry: any) => typeof entry === 'number' && Number.isFinite(entry))
}

/**
 * Classify a benchmark-like report as L3 effect evidence.
 *
 * L3 requires an external, independent driver (not mock/simulated), a declared
 * held-out task set, at least three runs per task, and recorded baseline/control
 * plus treatment results. Anything less is explicitly `not-claimed` so a mock
 * benchmark can never be written up as an effect proof.
 */
export function classifyEffectEvidence(report: any) {
  if (!report || typeof report !== 'object' || Array.isArray(report)) {
    return notClaimed('missing-report')
  }
  const causalValidity = report.causalValidity ?? report.suites?.e2e?.causalValidity ?? report.e2e?.causalValidity ?? null
  const driver = report.driver ?? report.e2e?.driver ?? report.suites?.e2e?.driver ?? null
  const mock =
    driver === 'mock' ||
    causalValidity === 'mock-non-causal' ||
    /(?:^|\s)--simulate-agent(?:\s|$)/.test(String(driver ?? ''))
  if (mock) {
    return notClaimed('mock-non-causal', { causalValidity: causalValidity ?? 'mock-non-causal', driver })
  }
  if (causalValidity !== 'external-driver' || typeof driver !== 'string' || !driver.trim()) {
    return notClaimed('causal-validity-unproven', { causalValidity, driver })
  }
  if (report.heldOut !== true) {
    return notClaimed('tasks-not-marked-held-out', { causalValidity, driver })
  }
  const tasks = Number(report.tasks ?? report.taskCount ?? report.e2e?.tasks)
  const runsPerTask = Number(report.runsPerTask ?? report.e2e?.runsPerTask)
  if (!Number.isFinite(tasks) || tasks < 1 || !Number.isFinite(runsPerTask) || runsPerTask < 3) {
    return notClaimed('tasks-or-runs-insufficient', { causalValidity, driver, tasks, runsPerTask })
  }
  const control = report.control ?? report.off ?? report.e2e?.off ?? null
  const treatment = report.treatment ?? report.on ?? report.e2e?.on ?? null
  if (!hasNumericStats(control) || !hasNumericStats(treatment)) {
    return notClaimed('control-or-treatment-missing', { causalValidity, driver, tasks, runsPerTask })
  }
  const results = report.counts ?? report.results ?? report.e2e?.counts ?? report.suites?.e2e?.counts ?? null
  if (!hasNumericStats(results)) {
    return notClaimed('results-missing', { causalValidity, driver, tasks, runsPerTask })
  }
  const baselineRef =
    typeof report.baseline === 'string'
      ? report.baseline
      : typeof report.baselineRef === 'string'
        ? report.baselineRef
        : typeof report.baselineGeneratedAt === 'string'
          ? report.baselineGeneratedAt
          : null
  return {
    level: 'L3',
    status: 'verified-effect',
    verified: true,
    label: 'L3 effect evidence from a recorded baseline/control evaluation',
    boundary: VERIFICATION_LEVELS.L3.boundary,
    evidence: {
      kind: 'effect-benchmark',
      driver,
      causalValidity,
      heldOut: true,
      tasks,
      runsPerTask,
      control: 'off/baseline',
      treatment: 'on/candidate',
      ...(baselineRef ? { baselineRef } : {}),
      results,
    },
  }
}
