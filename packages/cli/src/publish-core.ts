/**
 * Core single-item idempotent publishing and per-job file locking.
 *
 * Extracted from `publish.mjs` so `publish-command.mjs` can depend on the
 * publishing engine without introducing a circular import with the facade.
 */

import os from 'node:os'
import path from 'node:path'

import { layout } from './store.js'
import { acquireFileLock, nowIso } from './util.js'
import { isAutoMergedProposal, renderBody, type KnowledgeProposal } from './publish-render.js'
import type { PublishPolicy } from './publish-gates.js'
import {
  attemptOf,
  jobIntegrity,
  preflight,
  readGitHead,
  readJob,
  recordAttempt,
  saveJob,
  settle,
  type PlanItem,
  type PreflightFailure,
  type PreflightProvider,
  type PublishJob,
  type PublishResult,
  type VerifyResult,
} from './publish-plan.js'

export const SCHEMA = 1

const MAX_AUTO_ATTEMPTS = 5

export interface VerifyPayload {
  proposalId: string
  bodyHash: string
  slug?: string
  home?: string
  env?: NodeJS.ProcessEnv
  writtenAfter?: string | null
}

export interface PublishPayload {
  body: string
  slug: string
  type: string
  home?: string
  env?: NodeJS.ProcessEnv
}

/** The remote provider operations the publish engine calls. */
export interface PublishProvider extends PreflightProvider {
  PROVIDER_ID: string
  verify(payload: VerifyPayload): VerifyResult
  publish(payload: PublishPayload): PublishResult
}

export interface PublishItemOptions {
  scope: string
  cwd: string
  proposal: KnowledgeProposal
  item: PlanItem
  policy: PublishPolicy
  provider: PublishProvider
  home?: string
  env?: NodeJS.ProcessEnv
  auto?: boolean
  force?: boolean
  policyOverrides?: string[]
}

export type PublishOutcome =
  | {
      busy: true
      job: PublishJob | null
      item: PlanItem
      write: false
      result: null
      verified: null
      refused: string
    }
  | {
      busy?: false
      job: PublishJob
      item: PlanItem
      write: boolean
      result: PublishResult | null
      verified: VerifyResult | null
      refused?: string
      withdrawPending?: boolean
      alreadyVerified?: boolean
      drift?: VerifyResult | null
      blocked?: PreflightFailure
    }

export function withPublishLock<T>(
  scope: string,
  proposalId: string,
  cwd: string,
  fn: () => T,
): { busy: true; value: null } | { busy: false; value: T } {
  const lockPath = path.join(layout(scope, { cwd }).publishLocks, `${proposalId}.lock`)
  let release: () => void
  try {
    release = acquireFileLock(lockPath, { timeoutMs: 250, staleMs: 10 * 60 * 1000 })
  } catch (err) {
    if (/lock timeout/.test(String((err as Error).message))) return { busy: true, value: null }
    throw err
  }
  try {
    return { busy: false, value: fn() }
  } finally {
    release()
  }
}

export function publishItem(options: PublishItemOptions): PublishOutcome {
  const { scope, item, cwd } = options
  const locked = withPublishLock(scope, item.proposalId, cwd, () => publishItemLocked(options))
  if (locked.busy) {
    const job = readJob(scope, item.proposalId, { cwd })
    return {
      job: job ?? null,
      item,
      write: false,
      result: null,
      verified: null,
      busy: true,
      refused: 'publish-in-progress',
    }
  }
  return locked.value
}

export const isPersonalScopeReason = (reason: unknown): boolean =>
  typeof reason === 'string' && reason.startsWith('personal-scope(')

function publishItemLocked({
  scope,
  cwd,
  proposal,
  item,
  policy,
  provider,
  home = os.homedir(),
  env = process.env,
  auto = false,
  force = false,
  policyOverrides = [],
}: PublishItemOptions): PublishOutcome {
  const existing = readJob(scope, item.proposalId, { cwd })
  const usable = existing && typeof existing === 'object' && !Array.isArray(existing) ? existing : null
  const baseHead = policy.source === 'team' && typeof policy.teamRoot === 'string' ? readGitHead(policy.teamRoot) : null
  const autoMerged = policy.source === 'team' ? false : isAutoMergedProposal(proposal)
  const policyRecord = {
    hash: policy.hash,
    source: policy.source ?? 'local',
    enabled: policy.enabled,
    allowSkills: policy.allowSkills,
    denyProjects: policy.denyProjects,
    prefix: policy.prefix,
    requireIsolation: policy.requireIsolation === true,
    requireImageDigest: policy.requireImageDigest === true,
    autoMergeMemoryAdd: policy.autoMergeMemoryAdd === true,
  }
  let job: PublishJob = usable ?? {
    schema: SCHEMA,
    proposalId: item.proposalId,
    provider: provider.PROVIDER_ID,
    storeScope: scope,
    kind: item.kind,
    slug: item.slug,
    title: item.title,
    bodyHash: item.bodyHash,
    idempotencyKey: item.idempotencyKey,
    type: policy.type,
    project: item.project,
    policy: policyRecord,
    approval: { bucket: 'merged', appliedAt: (proposal.appliedAt as string | null | undefined) ?? null, autoMerged },
    teamRepoBaseHead: baseHead,
    state: 'approved',
    reason: null,
    createdAt: nowIso(),
    updatedAt: nowIso(),
    attempts: [],
    verify: { misses: 0, lastAt: null },
    remote: null,
    withdraw: null,
  }

  const integrity = jobIntegrity(job, item.proposalId)
  if (!integrity.ok) {
    job = saveJob(
      scope,
      {
        schema: SCHEMA,
        proposalId: item.proposalId,
        provider: provider.PROVIDER_ID,
        storeScope: scope,
        kind: item.kind,
        slug: item.slug,
        title: item.title,
        bodyHash: item.bodyHash,
        idempotencyKey: item.idempotencyKey,
        type: policy.type,
        project: item.project,
        policy: policyRecord,
        approval: { bucket: 'merged', appliedAt: (proposal.appliedAt as string | null | undefined) ?? null, autoMerged },
        teamRepoBaseHead: baseHead,
        state: 'needs-review',
        reason: `job-inconsistent: ${integrity.reason}`,
        detail: 'the local job file could not be trusted; inspect or delete it before publishing',
        createdAt: nowIso(),
        updatedAt: nowIso(),
        attempts: [],
        verify: { misses: 0, lastAt: null },
        remote: null,
        withdraw: null,
      },
      { cwd },
    )
    return { job, item, write: false, result: null, verified: null, refused: integrity.reason }
  }
  job = {
    ...job,
    policy: { ...(job.policy ?? {}), ...policyRecord },
    approval: {
      ...(job.approval ?? { bucket: 'merged' }),
      appliedAt: job.approval?.appliedAt ?? (proposal.appliedAt as string | null | undefined) ?? null,
      autoMerged,
    },
    teamRepoBaseHead: baseHead,
  }

  if (job.state === 'withdrawal-pending') {
    return {
      job,
      item,
      write: false,
      result: null,
      verified: null,
      refused: 'withdrawal-pending',
      withdrawPending: true,
    }
  }

  if (job.bodyHash !== item.bodyHash && job.state !== 'approved') {
    job = saveJob(scope, { ...job, state: 'needs-review', reason: 'body-changed-since-publish' }, { cwd })
    return { job, item, write: false, result: null, verified: null, refused: 'body-changed-since-publish' }
  }

  const gate = preflight({ home, env, provider })

  const overrides = policyOverrides.map((reason) => `policy:${reason}`)
  if (job.state === 'needs-review' && /^remote-drift\(/.test(String(job.reason ?? ''))) {
    if (!force) {
      return { job, item, write: false, result: null, verified: null, refused: `remote-drift-pending(${job.reason})` }
    }
    overrides.push(`review:${job.reason}`)
  }

  let drifted: string | null = null
  if (job.state === 'verified' && job.bodyHash === item.bodyHash) {
    const now = gate.ok
      ? provider.verify({
          proposalId: item.proposalId,
          bodyHash: item.bodyHash,
          slug: item.slug,
          home,
          env,
          writtenAfter: job.remote?.updatedAt ?? job.remote?.verifiedAt ?? null,
        })
      : { state: 'unreachable', detail: gate.detail ?? gate.reason }
    if (now.state === 'verified') {
      return { job, item, write: false, result: null, verified: { state: 'verified', remote: job.remote ?? null }, alreadyVerified: true }
    }
    if (now.state !== 'missing' && now.state !== 'conflict') {
      return { job, item, write: false, result: null, verified: { state: 'verified', remote: job.remote ?? null }, alreadyVerified: true }
    }
    if (!force) {
      job = saveJob(
        scope,
        {
          ...job,
          state: 'needs-review',
          reason: `remote-drift(${now.state})`,
          detail: 'the team brain no longer returns this page for this body; the local record was true when it was written',
        },
        { cwd },
      )
      return { job, item, write: false, result: null, verified: now, refused: `remote-drift(${now.state})`, drift: now }
    }
    drifted = now.state
    overrides.push(`remote-drift(${now.state})`)
  }

  if (!gate.ok) {
    job = saveJob(scope, { ...job, state: 'retryable-failure', reason: gate.reason, detail: gate.detail }, { cwd })
    return { job, item, write: false, result: null, verified: null, blocked: gate }
  }

  const before = provider.verify({ proposalId: item.proposalId, bodyHash: item.bodyHash, slug: item.slug, home, env })
  if (before.state === 'verified') {
    job = recordAttempt(job, {
      at: nowIso(),
      rc: null,
      timedOut: false,
      durationMs: before.durationMs ?? 0,
      detail: 'already readable back before writing',
      stderrTail: null,
      verify: 'verified',
    })
    job = saveJob(
      scope,
      {
        ...job,
        state: 'verified',
        reason: null,
        remote: {
          slug: before.remote?.slug ?? item.slug,
          dedupedInto: Boolean(before.remote?.dedupedInto),
          title: before.remote?.title ?? null,
          bodyHash: item.bodyHash,
          verifiedAt: nowIso(),
        },
      },
      { cwd },
    )
    return { job, item, write: false, result: null, verified: before, alreadyVerified: true }
  }
  if (before.state === 'conflict') {
    job = saveJob(scope, { ...job, state: 'needs-review', reason: `conflict: ${before.detail}` }, { cwd })
    return { job, item, write: false, result: null, verified: before, refused: 'conflict' }
  }

  job = saveJob(scope, { ...job, state: 'sending', reason: null }, { cwd })
  const body = renderBody({
    proposal,
    item,
    policy,
    publishedAt: (proposal.appliedAt as string | null | undefined) ?? job.createdAt,
  })
  const writeStartedAt = nowIso()
  const result = provider.publish({ body, slug: item.slug, type: policy.type, home, env })
  const verified = provider.verify({
    proposalId: item.proposalId,
    bodyHash: item.bodyHash,
    slug: item.slug,
    home,
    env,
    writtenAfter: writeStartedAt,
  })
  const settled = settle({ result, verified, job, slug: item.slug })
  job = recordAttempt(job, attemptOf(result, verified))
  let state = settled.state
  let reason = settled.reason
  if (auto && state === 'retryable-failure' && job.attempts.length >= MAX_AUTO_ATTEMPTS) {
    state = 'needs-review'
    reason = `retry-exhausted(${job.attempts.length}): automatic retries stop here; fix the cause, then run \`publish ${item.proposalId} --write\` yourself`
  }
  job = saveJob(
    scope,
    {
      ...job,
      state,
      reason,
      ...(overrides.length > 0 ? { overrode: [...new Set([...(job.overrode ?? []), ...overrides])] } : {}),
      detail: state === 'verified' ? null : job.detail ?? null,
      remote: settled.remote ?? job.remote,
      verify: { misses: settled.misses ?? (state === 'verified' ? 0 : job.verify?.misses ?? 0), lastAt: nowIso() },
    },
    { cwd },
  )
  return { job, item, write: true, result, verified }
}
