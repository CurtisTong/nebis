/**
 * Publishing accepted knowledge to the hosted team brain.
 *
 * The store is the authority for *what was proposed, approved and verified*.
 * The team brain is the authority for *what the team can read*. This module is
 * the seam: it turns one merged proposal into one remote page, keeps the local
 * job state a retry needs, and refuses to call anything published until the page
 * is readable back through the same query wrapper other members use.
 *
 * Three rules shape everything below:
 *
 *   1. The configured remote provider is the only writer. There is no direct
 *      HTTP or MCP call here; the kernel only speaks `remote-provider/v1` over
 *      stdin/stdout to the provider executable the team configured.
 *   2. A process exit code is evidence about the process, not about the team
 *      brain. `verified` requires a query hit carrying this proposal's marker.
 *   3. The local queue is *state*, not a copy. The body is regenerated from the
 *      merged proposal on every attempt, so the store never accumulates a second
 *      copy of team knowledge.
 *
 * The body carries the proposal id and a hash of the knowledge (not of the
 * rendered page): retries can therefore be identical without the timestamp
 * making every attempt a new document.
 */

import os from 'node:os'
import path from 'node:path'

import { layout } from './store.mjs'
import { acquireFileLock, nowIso, oneLine } from './util.mjs'
import { isAutoMergedProposal, renderBody } from './publish-render.mjs'
import { attemptOf, jobIntegrity, preflight, readGitHead, readJob, recordAttempt, saveJob, settle } from './publish-plan.mjs'

export { bodyHashOf, isAutoMergedProposal, knowledgeText, renderBody, titleOf } from './publish-render.mjs'
export { eligibilityOf, localPathIn, readPolicy, replayEvidenceOf } from './publish-gates.mjs'
export {
  STATES,
  exitCodeFor,
  jobFile,
  jobIntegrity,
  listJobs,
  planItem,
  preflight,
  projectIdentity,
  readGitHead,
  readJob,
  saveJob,
} from './publish-plan.mjs'
export { cmdProvider, cmdPublish } from './publish-command.mjs'

export const SCHEMA = 1

/**
 * How many automatic retries one job may spend before a person looks.
 *
 * Every failed wrapper run leaves a copy of the body in the platform's own
 * `pending-captures` queue, so an unbounded `retry --all` in a loop does not just
 * spin — it accumulates duplicate captures on the platform side, which the
 * platform's own retry then tries to flush. The platform's routing template
 * suggests `max_attempts: 5`; using the same number keeps one meaning for "too
 * many". A human's explicit `publish <id> --write` is not capped: that is a
 * person deciding to try again, and the count is visible in `publish status`.
 */
const MAX_AUTO_ATTEMPTS = 5

/**
 * Serialise publishes of *one* proposal, without taking the store lock.
 *
 * Two `publish --write` runs, or a `--write` racing `retry --all`, both pass the
 * "is it already there?" check while the other is still inside the wrapper —
 * and each failed wrapper run queues another platform-side copy. The store lock
 * would serialise the whole store for the wrapper's 7–180s, which is long enough
 * to make a hook drop its turn; a per-job lock costs nothing and covers exactly
 * the write being duplicated.
 */
export function withPublishLock(scope, proposalId, cwd, fn) {
  const lockPath = path.join(layout(scope, { cwd }).publishLocks, `${proposalId}.lock`)
  let release
  try {
    release = acquireFileLock(lockPath, { timeoutMs: 250, staleMs: 10 * 60 * 1000 })
  } catch (err) {
    if (/lock timeout/.test(String(err.message))) return { busy: true, value: null }
    throw err
  }
  try {
    return { busy: false, value: fn() }
  } finally {
    release()
  }
}

/**
 * Publish one planned item, idempotently.
 *
 * The order is: pre-flight, verify-before-write (a retry after a crash may find
 * the page already there), write, verify-after-write. The job file is written to
 * `sending` before the wrapper starts, so a crash leaves a state a retry can act
 * on rather than an invisible half-write.
 */
export function publishItem(options) {
  const { scope, item, cwd } = options
  // The lock is taken before the job file is even read: a second publisher that
  // started one millisecond ago is exactly the state this is here to observe.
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

export const isPersonalScopeReason = (reason) => typeof reason === 'string' && reason.startsWith('personal-scope(')

function publishItemLocked({ scope, cwd, proposal, item, policy, provider, home = os.homedir(), env = process.env, auto = false, force = false, policyOverrides = [] }) {
  const existing = readJob(scope, item.proposalId, { cwd })
  // `readJson` can return an array or a string; only a plain object is a job.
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
  let job = usable ?? {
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
    approval: { bucket: 'merged', appliedAt: proposal.appliedAt ?? null, autoMerged },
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
    // A job we cannot read is not a licence to write. It is also not proof the
    // page is absent, so it is a person's decision. The replacement job is built
    // from the plan, because the broken file cannot be trusted for its id either.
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
        approval: { bucket: 'merged', appliedAt: proposal.appliedAt ?? null, autoMerged },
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
      appliedAt: job.approval?.appliedAt ?? proposal.appliedAt ?? null,
      autoMerged,
    },
    teamRepoBaseHead: baseHead,
  }

  // A page a team admin has been asked to remove must not be quietly re-published
  // by a later `--write`: the local state would claim an outstanding withdrawal
  // while the team page is refreshed.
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

  // A different body under the same proposal id means the knowledge changed
  // after it was published. Overwriting silently would edit a team page on the
  // strength of a local edit, so this needs a person.
  if (job.bodyHash !== item.bodyHash && job.state !== 'approved') {
    job = saveJob(scope, { ...job, state: 'needs-review', reason: 'body-changed-since-publish' }, { cwd })
    return { job, item, write: false, result: null, verified: null, refused: 'body-changed-since-publish' }
  }

  const gate = preflight({ home, env, provider })

  // A job recorded as verified is not a licence to skip the team brain forever.
  // The recorded answer is a fact about a moment: a team admin can delete the
  // page, a restore from backup can bring back a `verified` that stopped being
  // true, and a wrapper that reported success can have had its team side queued
  // instead of written. `publish status --verify` already names that drift and
  // exits `3` — but until this check ran here too, the only way to repair it was
  // to delete the job file by hand, which is not something a tool may require.
  //
  // So the recorded answer is re-checked before it is trusted, and only a
  // *definitive* negative counts as drift: `unchecked`/`unreachable` mean the
  // question could not be asked, and a machine that cannot ask must not turn a
  // published page into a failure (that is what the old short-circuit protected).
  // A drift refusal parks the job, and re-running `--write` must not walk past
  // it: without this the refusal was advisory, because the very next `--write`
  // skipped the drift check (the state was no longer `verified`) and published.
  // Scoped to drift on purpose — for the other `needs-review` reasons, re-running
  // `--write` is the documented escape hatch (a verify miss may just be indexing
  // lag, and the write/verify that follows decides), so requiring `--force`
  // there would turn a normal repair into an override.
  const overrides = policyOverrides.map((reason) => `policy:${reason}`)
  if (job.state === 'needs-review' && /^remote-drift\(/.test(String(job.reason ?? ''))) {
    if (!force) {
      return { job, item, write: false, result: null, verified: null, refused: `remote-drift-pending(${job.reason})` }
    }
    overrides.push(`review:${job.reason}`)
  }

  let drifted = null
  if (job.state === 'verified' && job.bodyHash === item.bodyHash) {
    // Anchored on the recorded write, so a page that has vanished can be told
    // apart from one the semantic search simply cannot see. Without the anchor
    // this re-check never reached the listing, and a deleted page stayed
    // `verified` for ever.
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
      // Nothing was proven either way: keep the recorded answer and say nothing.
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
    // A person said to put it back. Record that it took an override.
    drifted = now.state
    overrides.push(`remote-drift(${now.state})`)
  }

  if (!gate.ok) {
    job = saveJob(scope, { ...job, state: 'retryable-failure', reason: gate.reason, detail: gate.detail }, { cwd })
    return { job, item, write: false, result: null, verified: null, blocked: gate }
  }

  // Already readable back with this body: a retry after a crash, or a second
  // `--write`. Record the verification instead of writing a second page.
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
  const body = renderBody({ proposal, item, policy, publishedAt: proposal.appliedAt ?? job.createdAt })
  // Taken before the wrapper runs: the verification below may fall back to the
  // team's recent-page listing, and it has to know which side of *this* attempt
  // a page seen there belongs to.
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
    // An automatic retry loop is what fills the platform's pending queue with
    // copies of the same body. Stop spending attempts and hand it to a person.
    state = 'needs-review'
    reason = `retry-exhausted(${job.attempts.length}): automatic retries stop here; fix the cause, then run \`publish ${item.proposalId} --write\` yourself`
  }
  job = saveJob(
    scope,
    {
      ...job,
      state,
      reason,
      // An override list is a record, not a status: it says a person went past a
      // named reason, and stays with the job so `publish status` can show it.
      ...(overrides.length > 0 ? { overrode: [...new Set([...(job.overrode ?? []), ...overrides])] } : {}),
      // A verified job carrying the last refusal's explanation reads as a current
      // problem. The reason it was parked is in `overrode` now, where it is a
      // record of what happened rather than a claim about now.
      detail: state === 'verified' ? null : job.detail ?? null,
      remote: settled.remote ?? job.remote,
      verify: { misses: settled.misses ?? (state === 'verified' ? 0 : job.verify?.misses ?? 0), lastAt: nowIso() },
    },
    { cwd },
  )
  return { job, item, write: true, result, verified }
}
