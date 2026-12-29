/**
 * Read-only Knowledge Lifecycle flow helpers (P1-02).
 *
 * Computes visible stage state and next commands from the existing store and
 * projections. Nothing here writes, changes ranking, or adds policy fields.
 */
import { isLearnable } from './record.js'
import { readBatch, readCounter, readQueueSince } from './store.js'

/** Current reflection/capture window for one scope. */
export function readReflectionState(scope: any, { cwd, counter = null, batch = undefined, onWarning = () => {} }: any = {}) {
  const activeCounter = counter ?? readCounter(scope, {
    cwd,
    onError: (err: any) => onWarning(err),
  })
  const openBatch = batch !== undefined
    ? batch
    : readBatch(scope, { cwd, onError: (err: any) => onWarning(err) })
  const sinceMs = new Date(activeCounter?.since ?? 0).getTime()
  const since = Number.isFinite(sinceMs) ? sinceMs : 0
  const records = readQueueSince(scope, since, { cwd, onError: () => {} })
  const learnableInWindow = records.filter(isLearnable).length
  return {
    counter: activeCounter,
    batch: openBatch,
    learnableInWindow,
    reflectWouldOpen: !openBatch && learnableInWindow > 0,
  }
}

/**
 * Stage visibility + next-step hints for `status --json` and text views.
 * Every command string reuses an existing command surface.
 */
export function buildLifecycleOverview({
  scope,
  batch = null,
  learnableInWindow = 0,
  reflectWouldOpen = false,
  pendingProposals = 0,
  pendingVerification = null,
  captured = 0,
  dropped = 0,
  activeMemory = 0,
  skills = 0,
}: any = {}) {
  const scoped = `--scope ${scope}`
  const levels = pendingVerification?.byLevel ?? {}
  const nextActions: any[] = []
  if (batch) {
    nextActions.push({
      stage: 'Reflect',
      action: 'reflect',
      count: Array.isArray(batch.records) ? batch.records.length : 0,
      command: `nebis reflect --compact ${scoped}`,
      reason: 'reflection-batch-open',
    })
  } else if (reflectWouldOpen && learnableInWindow > 0) {
    nextActions.push({
      stage: 'Reflect',
      action: 'reflect',
      count: learnableInWindow,
      command: `nebis reflect --compact ${scoped}`,
      reason: 'learnable-records-waiting',
    })
  }
  if (pendingProposals > 0) {
    nextActions.push({
      stage: 'Review',
      action: 'review-proposals',
      count: pendingProposals,
      command: `nebis proposal list ${scoped}`,
      reason: 'pending-proposals',
    })
  }
  return {
    scope,
    stages: {
      capture: {
        recorded: captured,
        dropped,
        learnableInWindow,
        nextCommand: 'nebis add "<rule>" --draft',
      },
      reflect: {
        due: Boolean(batch),
        batchId: batch?.id ?? null,
        records: Array.isArray(batch?.records) ? batch.records.length : 0,
        attempts: batch?.attempts ?? 0,
        learnableInWindow,
        nextCommand: batch || reflectWouldOpen ? `nebis reflect --compact ${scoped}` : null,
      },
      propose: {
        pending: pendingProposals,
        nextCommand: batch
          ? `nebis propose --file <proposal.json> ${scoped}`
          : pendingProposals > 0
            ? `nebis proposal show <id> ${scoped}`
            : null,
      },
      verify: {
        pending: pendingProposals,
        levels: {
          L1: Number(levels.L1) || 0,
          L2: Number(levels.L2) || 0,
          L3: Number(levels.L3) || 0,
          unverified: Number(levels.unverified) || 0,
          'not-applicable': Number(levels['not-applicable']) || 0,
        },
        nextCommand: pendingProposals > 0 ? `nebis proposal show <id> ${scoped}` : null,
      },
      review: {
        pending: pendingProposals,
        nextCommand: pendingProposals > 0 ? `nebis proposal list ${scoped}` : null,
      },
      recall: {
        activeMemory,
        skills,
        nextCommand: activeMemory + skills > 0 ? `nebis recall "<keywords>" ${scoped}` : null,
      },
    },
    nextActions,
  }
}
