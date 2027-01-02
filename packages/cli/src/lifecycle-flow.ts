/**
 * Read-only Knowledge Lifecycle flow helpers (P1-02).
 *
 * Computes visible stage state and next commands from the existing store and
 * projections. Nothing here writes, changes ranking, or adds policy fields.
 */
import { isLearnable } from './record.js'
import { readBatch, readCounter, readQueueSince, type BatchRecord, type CounterState, type StoreError } from './store.js'

export interface ReflectionStateOptions {
  cwd?: string
  counter?: CounterState | null
  batch?: BatchRecord | null
  onWarning?: (err: StoreError) => void
}

export interface ReflectionState {
  counter: CounterState
  batch: BatchRecord | null
  learnableInWindow: number
  reflectWouldOpen: boolean
}

/** Current reflection/capture window for one scope. */
export function readReflectionState(scope: string, { cwd, counter = null, batch = undefined, onWarning = () => {} }: ReflectionStateOptions = {}): ReflectionState {
  const activeCounter = counter ?? readCounter(scope, {
    cwd,
    onError: (err) => onWarning(err),
  })
  const openBatch = batch !== undefined
    ? batch
    : readBatch(scope, { cwd, onError: (err) => onWarning(err) })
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

export interface LifecycleNextAction {
  stage: string
  action: string
  count: number
  command: string
  reason: string
  [key: string]: unknown
}

export interface CoreWorkflowStage {
  stage: 'init' | 'doctor' | 'work' | 'review' | 'improve'
  step: 'init' | 'doctor' | 'work' | 'review' | 'improve'
  command: string
  description: string
  [key: string]: unknown
}

export interface LifecycleOverviewInput {
  scope?: string
  batch?: unknown
  learnableInWindow?: number
  reflectWouldOpen?: boolean
  pendingProposals?: number
  pendingVerification?: { byLevel?: Record<string, unknown> } | null
  captured?: number
  dropped?: number
  activeMemory?: number
  skills?: number
}

export interface LifecycleOverviewResult {
  scope: string | undefined
  stages: {
    capture: Record<string, unknown>
    reflect: Record<string, unknown>
    propose: Record<string, unknown>
    verify: Record<string, unknown>
    review: Record<string, unknown>
    recall: Record<string, unknown>
  }
  nextActions: LifecycleNextAction[]
  coreWorkflow: CoreWorkflowStage[]
  [key: string]: unknown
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
}: LifecycleOverviewInput = {}): LifecycleOverviewResult {
  const openBatch = batch as { id?: string | null; records?: unknown[]; attempts?: number } | null | undefined
  const scoped = `--scope ${scope}`
  const scopeSuffix = scope ? ` ${scoped}` : ''
  const coreWorkflow: CoreWorkflowStage[] = [
    {
      stage: 'init',
      step: 'init',
      command: `nebis setup --write${scopeSuffix}`,
      description: 'Initialize the store, connect a host and apply the preset.',
    },
    {
      stage: 'doctor',
      step: 'doctor',
      command: `nebis doctor --json${scopeSuffix}`,
      description: 'Check the store, hooks, permissions and diagnostics.',
    },
    {
      stage: 'work',
      step: 'work',
      command: `nebis recall "<query>"${scopeSuffix}`,
      description: 'Recall local guidance or capture a rule with nebis add "<rule>" --draft.',
    },
    {
      stage: 'review',
      step: 'review',
      command: `nebis today --json${scopeSuffix}`,
      description: 'Review proposals, then decide with proposal and export.',
    },
    {
      stage: 'improve',
      step: 'improve',
      command: `nebis reflect --compact --json${scopeSuffix}`,
      description: 'Reflect on captured sessions and check health feedback.',
    },
  ]
  const levels = pendingVerification?.byLevel ?? {}
  const nextActions: LifecycleNextAction[] = []
  if (openBatch) {
    nextActions.push({
      stage: 'Reflect',
      action: 'reflect',
      count: Array.isArray(openBatch.records) ? openBatch.records.length : 0,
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
        due: Boolean(openBatch),
        batchId: openBatch?.id ?? null,
        records: Array.isArray(openBatch?.records) ? openBatch.records.length : 0,
        attempts: openBatch?.attempts ?? 0,
        learnableInWindow,
        nextCommand: openBatch || reflectWouldOpen ? `nebis reflect --compact ${scoped}` : null,
      },
      propose: {
        pending: pendingProposals,
        nextCommand: openBatch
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
    coreWorkflow,
  }
}
