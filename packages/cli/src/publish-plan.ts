/**
 * Publish planning, job state and remote verification helpers.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import {
  NO_PROVIDER_MESSAGE,
  type ProviderCheck,
  type ProviderDoctorReport,
  type PublishResult,
  type RemoteRecord,
  type VerifyResult,
} from './remote-provider.js'
export type { ProviderCheck, ProviderDoctorReport, PublishResult, RemoteRecord, VerifyResult } from './remote-provider.js'
import { findProjectRoot } from './scope.js'
import { layout, readMemory } from './store.js'
import type { StoreScopeOptions } from './store-lock.js'
import { assertProposalId } from './validate.js'
import { appendJsonl, ensureDir, exists, nowIso, oneLine, readJson, sha256, writeJson } from './util.js'
import { bodyHashOf, isAutoMergedProposal, knowledgeText, titleOf, type KnowledgeProposal } from './publish-render.js'
import { eligibilityOf, replayEvidenceOf, type PublishPolicy, type ReplayEvidence } from './publish-gates.js'

export const STATES = [
  'approved',
  'queued',
  'sending',
  'verified',
  'retryable-failure',
  'needs-review',
  'withdrawal-pending',
]

/** Two consecutive query misses is a pattern, not indexing lag. */
const VERIFY_MISSES_BEFORE_REVIEW = 2

export interface ProjectIdentityOptions {
  cwd?: string
  home?: string
  root?: string | null
  fallbackToCwd?: boolean
}

export interface ProjectIdentity {
  root: string | null
  name: string | null
  remote: string | null
  id: string
}

export function projectIdentity({
  cwd = process.cwd(),
  home = os.homedir(),
  root = null,
  fallbackToCwd = true,
}: ProjectIdentityOptions = {}): ProjectIdentity {
  const resolved = root ?? (fallbackToCwd ? findProjectRoot(cwd, { home }) : null)
  const name = resolved ? path.basename(resolved) : null
  const remote = resolved ? gitRemote(resolved) : null
  // A user-scope claim with no project of origin is not "the directory I happen
  // to be in": it is a claim that belongs to no repository. The id says exactly
  // that rather than borrowing a repository's identity for a page it never came
  // from.
  const basis = remote ?? (name ? `project:${name}` : 'scope:user')
  return { root: resolved, name, remote, id: sha256(basis).slice(0, 12) }
}

/** A directory is a project only if it carries the marker the kernel itself uses. */
function looksLikeProject(root: string): boolean {
  try {
    return fs.existsSync(path.join(root, '.git')) || fs.existsSync(path.join(root, '.nebis'))
  } catch {
    return false
  }
}

/**
 * Which repository a merged memory claim came from.
 *
 * `propose` deletes `project` from the proposal, so the only surviving record of
 * the origin is the merged memory row that `accept` wrote: it carries both the
 * proposal id and the project root discovered at accept time. Looking it up is
 * what lets a user-scope claim be published with its real origin instead of the
 * publisher's current directory.
 */
function memoryOrigin(scope: string, proposalId: string, cwd: string): string | null {
  try {
    return readMemory(scope, { cwd }).find((row) => row && row.proposal === proposalId)?.project ?? null
  } catch {
    return null
  }
}

/** The origin URL, so the id survives a re-clone into another directory. */
function gitRemote(root: string): string | null {
  try {
    const text = fs.readFileSync(path.join(root, '.git', 'config'), 'utf8')
    const match = /\[remote "origin"\][^\[]*?url\s*=\s*(\S+)/.exec(text)
    return match ? match[1].trim() : null
  } catch {
    return null
  }
}

function hexHead(value: unknown): string | null {
  const text = String(value ?? '').trim()
  return /^[0-9a-f]{40}$/i.test(text) ? text.toLowerCase() : null
}

function gitCommonDir(gitDir: string): string {
  try {
    const text = fs.readFileSync(path.join(gitDir, 'commondir'), 'utf8').trim()
    if (!text) return gitDir
    return path.resolve(gitDir, text)
  } catch {
    return gitDir
  }
}

/**
 * Read the HEAD commit without spawning git.
 *
 * Handles a normal `.git` directory, detached HEAD, loose refs, packed refs,
 * and `.git` files written by worktrees/submodules. Returns null for anything
 * that is not a readable Git checkout rather than making publish fail.
 */
export function readGitHead(repoRoot: unknown): string | null {
  if (typeof repoRoot !== 'string' || repoRoot === '') return null
  try {
    const dotgit = path.join(repoRoot, '.git')
    let gitDir = dotgit
    const stat = fs.lstatSync(dotgit)
    if (stat.isFile()) {
      const text = fs.readFileSync(dotgit, 'utf8')
      const match = /^gitdir:\s*(.+)$/m.exec(text)
      if (!match) return null
      gitDir = path.resolve(repoRoot, match[1].trim())
    } else if (!stat.isDirectory()) {
      return null
    }
    const head = fs.readFileSync(path.join(gitDir, 'HEAD'), 'utf8').trim()
    const detached = hexHead(head)
    if (detached) return detached
    const ref = /^ref:\s*(.+)$/.exec(head)
    if (!ref) return null
    const refName = ref[1].trim()
    if (!refName || refName.includes('..') || path.isAbsolute(refName)) return null
    const common = gitCommonDir(gitDir)
    for (const base of gitDir === common ? [gitDir] : [gitDir, common]) {
      try {
        const loose = hexHead(fs.readFileSync(path.join(base, refName), 'utf8'))
        if (loose) return loose
      } catch {
        /* try packed-refs */
      }
    }
    try {
      const packed = fs.readFileSync(path.join(common, 'packed-refs'), 'utf8')
      for (const line of packed.split(/\r?\n/)) {
        if (!line || line.startsWith('#') || line.startsWith('^')) continue
        const [sha, name] = line.trim().split(/\s+/, 2)
        if (name === refName) {
          const value = hexHead(sha)
          if (value) return value
        }
      }
    } catch {
      /* no packed refs */
    }
    return null
  } catch {
    return null
  }
}

export interface PlanItemInput {
  proposal: KnowledgeProposal
  bucket: string
  policy: PublishPolicy
  cwd: string
  storeScope: string
  home?: string
  config?: Record<string, unknown>
  providerId?: string | null
}

/** One proposal as `publish plan` reports it. */
export interface PlanItem {
  proposalId: string
  kind: string | undefined
  bucket: string
  state: 'approved' | 'not-approved'
  eligible: boolean
  reasons: string[]
  slug: string
  bodyHash: string
  idempotencyKey: string
  title: string
  project: { name: string | null; id: string }
  risk: unknown
  storeScope: string
  replay?: ReplayEvidence | null
  [key: string]: unknown
}

export function planItem({
  proposal,
  bucket,
  policy,
  cwd,
  storeScope,
  home = os.homedir(),
  config = {},
  providerId = null,
}: PlanItemInput): PlanItem {
  const remembered =
    typeof proposal.project === 'string' && looksLikeProject(proposal.project) ? proposal.project : null
  const userScope = storeScope === 'user'
  // The user store aggregates repositories, so the publisher's cwd is not the
  // origin. Use the merged memory row's recorded project, or none.
  const origin = userScope && proposal.scope === 'memory' ? memoryOrigin(storeScope, proposal.id, cwd) : null
  const project = projectIdentity({
    cwd,
    home,
    root: remembered ?? (origin && looksLikeProject(origin) ? origin : null),
    fallbackToCwd: !userScope,
  })
  const text = knowledgeText(proposal)
  const bodyHash = bodyHashOf({ kind: proposal.scope, text, projectId: project.id })
  const replay = proposal.scope === 'skill' ? replayEvidenceOf({ proposal, storeScope, cwd, config }) : null
  const reasons = eligibilityOf({
    proposal,
    policy,
    project,
    storeScope,
    text,
    replay,
  })
  const approved = bucket === 'merged'
  if (!approved) reasons.unshift(`not-approved(${bucket === 'pending' ? 'pending' : String(bucket)})`)
  return {
    proposalId: proposal.id,
    kind: proposal.scope,
    bucket,
    state: approved ? 'approved' : 'not-approved',
    eligible: reasons.length === 0,
    reasons,
    slug: `${policy.prefix}/${proposal.id}`,
    bodyHash,
    // The target is part of the key: the same knowledge published to a different
    // remote provider is a different write. With no provider configured the plan
    // is still local and the key says so rather than naming a backend.
    idempotencyKey: `${proposal.id}:${bodyHash}:${providerId ?? 'unconfigured'}`,
    title: titleOf(proposal, text),
    project: { name: project.name, id: project.id },
    risk: proposal.risk ?? null,
    storeScope,
    ...(proposal.scope === 'skill' ? { replay } : {}),
  }
}

/* ------------------------------------------------------------ the job state */

/** One write attempt recorded on a job. */
export interface PublishAttempt {
  at: string
  rc: number | null
  timedOut: boolean
  durationMs: number
  detail: string | null
  stderrTail: string | null
  verify: string | null
}

/** The remote side of a publish job. */
/** The withdrawal record kept on a job. */
export interface WithdrawRecord {
  requestedAt?: string | null
  supported?: boolean
  detail?: string | null
  remoteCapability?: {
    tool?: string
    kind?: string
    restorableForHours?: number
    restoreTool?: string
    [key: string]: unknown
  } | null
  [key: string]: unknown
}

/** The local record of one proposal's publish state. */
export interface PublishJob {
  schema?: number
  proposalId: string
  provider?: string
  storeScope?: string
  kind?: string
  slug: string
  title: string
  bodyHash: string
  idempotencyKey: string
  type?: string
  project?: { name?: string | null; id?: string } | null
  policy?: Record<string, unknown>
  approval?: { bucket?: string; appliedAt?: string | null; autoMerged?: boolean }
  teamRepoBaseHead?: string | null
  state: string
  reason: string | null
  detail?: string | null
  createdAt: string
  updatedAt: string
  attempts: PublishAttempt[]
  verify?: { misses?: number; lastAt?: string | null }
  remote: RemoteRecord | null
  withdraw?: WithdrawRecord | null
  overrode?: string[]
  [key: string]: unknown
}

export interface UnreadableJob {
  file: string
  message: string
}

export type JobIntegrity = { ok: true; reason: null } | { ok: false; reason: string }

export function jobFile(scope: string, proposalId: string, opts: StoreScopeOptions = {}): string {
  // The id becomes a file name. `publish retry --all` reads ids out of job
  // files, so this is the one place a hand-edited `../..` would otherwise turn
  // into a write outside the store.
  assertProposalId(proposalId)
  return path.join(layout(scope, opts).publishJobs, `${proposalId}.json`)
}

export function readJob(scope: string, proposalId: string, opts: StoreScopeOptions = {}): PublishJob | null {
  let file: string
  try {
    file = jobFile(scope, proposalId, opts)
  } catch {
    return null
  }
  if (!exists(file)) return null
  try {
    return readJson<PublishJob | null>(file)
  } catch (err) {
    const error = err as Error
    error.message = `the publish job for ${proposalId} is unreadable: ${error.message}`
    throw error
  }
}

/**
 * Is a recorded job still self-consistent enough to act on?
 *
 * A job file is local state, and local state gets hand-edited, half-written and
 * restored from backups. `verified` is the one claim that must never be taken
 * on trust: it is only worth anything when it names the page it was verified
 * against. Anything else goes back through a real query rather than being
 * reported as published.
 */
export function jobIntegrity(job: unknown, expectedId: string | null = null): JobIntegrity {
  if (!job || typeof job !== 'object' || Array.isArray(job)) return { ok: false, reason: 'job-not-an-object' }
  const record = job as Record<string, unknown>
  if (typeof record.proposalId !== 'string' || (expectedId && record.proposalId !== expectedId)) {
    return { ok: false, reason: 'job-proposal-id-mismatch' }
  }
  try {
    assertProposalId(record.proposalId)
  } catch {
    return { ok: false, reason: 'job-proposal-id-invalid' }
  }
  if (typeof record.bodyHash !== 'string' || record.bodyHash === '') return { ok: false, reason: 'job-hash-missing' }
  if (!STATES.includes(record.state as string)) return { ok: false, reason: `job-state-unknown(${oneLine(record.state ?? 'none')})` }
  if (record.state === 'verified') {
    const remote = record.remote as Record<string, unknown> | null | undefined
    if (!remote || typeof remote !== 'object') return { ok: false, reason: 'job-verified-without-remote' }
    if (typeof remote.slug !== 'string' || remote.slug === '') return { ok: false, reason: 'job-verified-without-slug' }
    if (remote.bodyHash !== record.bodyHash) return { ok: false, reason: 'job-verified-with-another-hash' }
    if (typeof remote.verifiedAt !== 'string' || !Number.isFinite(Date.parse(remote.verifiedAt))) {
      return { ok: false, reason: 'job-verified-without-time' }
    }
  }
  return { ok: true, reason: null }
}

export function listJobs(scope: string, opts: StoreScopeOptions = {}): { jobs: PublishJob[]; unreadable: UnreadableJob[] } {
  const dir = layout(scope, opts).publishJobs
  if (!exists(dir)) return { jobs: [], unreadable: [] }
  const jobs: PublishJob[] = []
  const unreadable: UnreadableJob[] = []
  for (const name of fs.readdirSync(dir).filter((entry) => entry.endsWith('.json')).sort()) {
    const file = path.join(dir, name)
    try {
      const job = readJson<unknown>(file)
      // A JSON document that is not a job is exactly as unusable as one that
      // does not parse, and it must not be counted as a state named "undefined".
      if (!job || typeof job !== 'object' || Array.isArray(job)) {
        unreadable.push({ file, message: 'the job file does not hold a JSON object' })
        continue
      }
      const expected = name.replace(/\.json$/, '')
      const record = job as Record<string, unknown>
      if (record.proposalId !== expected) {
        unreadable.push({ file, message: `the job names ${oneLine(record.proposalId ?? 'nothing')}, not ${expected}` })
        continue
      }
      jobs.push(job as PublishJob)
    } catch (err) {
      unreadable.push({ file, message: (err as Error).message })
    }
  }
  return { jobs, unreadable }
}

/**
 * Persist one transition, and log it next to the job.
 *
 * The write is atomic and happens *before* the log line, so a crash can lose the
 * log entry for a transition that did happen — never the reverse.
 */
export function saveJob(scope: string, job: PublishJob, opts: StoreScopeOptions = {}): PublishJob {
  const at = nowIso()
  const next = { ...job, updatedAt: at }
  const file = jobFile(scope, job.proposalId, opts)
  // A store created by an older kernel has no `publish/` yet; the first job is
  // what creates it, rather than requiring a re-`init`.
  ensureDir(path.dirname(file))
  writeJson(file, next)
  appendJsonl(layout(scope, opts).publishLog, {
    ts: at,
    event: 'publish',
    proposalId: next.proposalId,
    state: next.state,
    reason: next.reason ?? null,
    remote: next.remote?.slug ?? null,
  })
  return next
}

export function attemptOf(result: PublishResult, verify: VerifyResult | null | undefined): PublishAttempt {
  return {
    at: nowIso(),
    rc: result.rc ?? null,
    timedOut: Boolean(result.timedOut),
    durationMs: result.durationMs ?? 0,
    detail: result.detail ?? null,
    stderrTail: result.stderrTail ? oneLine(result.stderrTail, 400) : null,
    verify: verify ? verify.state : null,
  }
}

export function recordAttempt(job: PublishJob, attempt: PublishAttempt): PublishJob {
  const attempts = [...(Array.isArray(job.attempts) ? job.attempts : []), attempt]
  // Enough history to see "it kept failing", without letting a retry loop turn
  // one job file into an unbounded log.
  return { ...job, attempts: attempts.slice(-10) }
}

/* --------------------------------------------------------------- the writer */

/**
 * The checks that stop a complete write attempt from being wasted.
 *
 * Kept separate from `provider doctor` on purpose: doctor is a report, this is a
 * gate. Both read the same files; only this one refuses to run the wrapper.
 */
export interface PreflightProvider {
  doctor(opts: { probe: boolean; env: NodeJS.ProcessEnv }): ProviderDoctorReport
}

export type PreflightFailure = { ok: false; reason: string; detail?: string }
export type PreflightResult = { ok: true; reason?: undefined; detail?: undefined } | PreflightFailure

export interface PreflightInput {
  home?: string
  env?: NodeJS.ProcessEnv
  provider?: PreflightProvider | null
}

export function preflight({ home = os.homedir(), env = process.env, provider }: PreflightInput = {}): PreflightResult {
  // Every provider is asked the same question, read-only: would a write be
  // attempted? No branch here knows a backend's files or wording.
  if (!provider) {
    return { ok: false, reason: 'provider-not-configured', detail: NO_PROVIDER_MESSAGE }
  }
  const check = provider.doctor({ probe: false, env })
  // `preflight` is the provider's answer to "would a write be attempted";
  // `ok` may also cover a probe that a pre-flight deliberately skips. A
  // provider that does not distinguish the two gets `ok` from doctor().
  const ready = typeof check?.preflight === 'boolean' ? check.preflight : Boolean(check?.ok)
  if (ready) return { ok: true }
  const firstFail = (Array.isArray(check?.checks) ? check.checks : []).find((entry) => entry.status === 'fail')
  return {
    ok: false,
    reason: 'provider-not-ready',
    detail: firstFail?.detail ?? 'the remote provider is not ready',
  }
}

/**
 * Decide the state after a write and a query-back.
 *
 * The order matters: a readable page wins over a non-zero exit code (the
 * personal half of a dual write can fail after the team half succeeded), and a
 * readable page with the wrong hash is a conflict rather than a success.
 */
export interface SettleInput {
  result?: PublishResult | null
  verified?: VerifyResult | null
  job: PublishJob
  slug: string
}

export interface SettleResult {
  state: string
  reason: string | null
  remote?: RemoteRecord | null
  misses?: number
}

export function settle({ result, verified, job, slug }: SettleInput): SettleResult {
  // A recent-page listing has a slug and a timestamp but no body. It can say a
  // page exists, not that this proposal's marker and hash are on it; an older
  // provider reporting that as `verified` must not turn a guess into a
  // successful publish. Treat it as unchecked so it is retried/reviewed.
  if (verified?.state === 'verified' && verified.remote?.via === 'listing') {
    verified = {
      state: 'unchecked',
      consulted: true,
      detail: 'the provider verified by a recent-page listing only; the body marker and hash were not read back',
      remote: null,
    }
  }
  if (verified?.state === 'verified') {
    return {
      state: 'verified',
      reason: null,
      remote: {
        slug: verified.remote?.slug ?? slug,
        dedupedInto: Boolean(verified.remote?.dedupedInto),
        title: verified.remote?.title ?? null,
        bodyHash: verified.remote?.bodyHash ?? job.bodyHash,
        verifiedAt: nowIso(),
        // Which question was answered. A verified answer is expected to come
        // from a query that found the page *and* its body marker; `via` is kept
        // for older jobs and providers, but a listing-only answer is normalised
        // to `unchecked` above.
        ...(verified.remote?.via ? { via: verified.remote.via } : {}),
        ...(verified.remote?.updatedAt ? { updatedAt: verified.remote.updatedAt } : {}),
      },
    }
  }
  // Some refusals are deterministic: the same body, run again, meets the same
  // refusal. Measured on a live dual write — the personal brain already held the
  // page, so `capture` answered `revision_required`, the wrapper returned rc=1,
  // and every retry wrote again, failed the same way and queued another copy in
  // the platform's pending captures. Retrying is not a plan; a person is.
  //
  // Checked before the `unchecked` branch on purpose: a refused write also fails
  // to reach the team, so it would otherwise be filed as "the team was asked and
  // did not surface this page" and retried five times.
  if (result && typeof result.terminalRefusal === 'string' && result.terminalRefusal !== '') {
    // A provider that knows a refusal is deterministic says so on its own
    // result (`terminalRefusal` + human `reason`); the kernel never parses
    // provider stderr or hardcodes one backend's wording.
    const why = result.reason ? `: ${oneLine(result.reason)}` : ''
    return { state: 'needs-review', reason: `wrapper-refused(${oneLine(result.terminalRefusal)})${why}`, remote: null }
  }
  if (verified?.state === 'conflict') {
    return { state: 'needs-review', reason: `conflict: ${verified.detail}`, remote: verified.remote ?? null }
  }
  if (verified?.state === 'unreachable') {
    // The team brain was asked and the answer could not be read. Nothing is
    // proven either way, so this must not consume one of the two misses.
    return { state: 'retryable-failure', reason: `verify-unreachable: ${verified.detail ?? 'the team query failed'}` }
  }
  if (verified?.state === 'unchecked') {
    // The team was not reached, or it was reached and the search did not surface
    // this page. Those are different problems and one wording used to cover both:
    // a publish measured on 2026-12-10 wrote its page to the team brain (the
    // wrapper logged `t_rc=0`, the page answered `get_page`) and was still
    // reported as "the wrapper did not route this to the team brain".
    //
    // Neither case justifies writing again, so both stay a miss; the reason says
    // which one happened.
    const misses = (job.verify?.misses ?? 0) + 1
    // `consulted: false` is the protocol's explicit answer; the detail wording is
    // a compatibility fallback for providers written before that field existed.
    const notRouted =
      verified.consulted === false || /no \[team\] section|routing off/i.test(String(verified.detail ?? ''))
    const reason = notRouted
      ? `team-not-consulted: the provider did not consult the team, so it was never asked (${verified.detail ?? 'the remote was not asked'})`
      : `team-not-confirmed: the team was asked and did not surface this page (${verified.detail ?? 'the search returned nothing about it'})`
    if (misses >= VERIFY_MISSES_BEFORE_REVIEW) return { state: 'needs-review', reason, misses }
    return { state: 'retryable-failure', reason, misses }
  }
  const rc = result?.rc ?? null
  if (!result) return { state: 'retryable-failure', reason: 'write-not-attempted', remote: null }
  if (result.timedOut) return { state: 'retryable-failure', reason: 'wrapper-timeout', remote: null }
  if (rc === 0) {
    const misses = (job.verify?.misses ?? 0) + 1
    if (misses >= VERIFY_MISSES_BEFORE_REVIEW) {
      return {
        state: 'needs-review',
        reason: `verify-miss(${misses}): the wrapper reported success but the team query never returned this proposal`,
        remote: null,
        misses,
      }
    }
    return {
      state: 'retryable-failure',
      reason: `verify-miss(${misses}): wrapper rc=0 but the page is not readable back yet`,
      remote: null,
      misses,
    }
  }
  // A wrapper that refuses (2 = configuration/credential stub, 127 = the CLI it
  // calls is missing) is telling us the machine is not ready. That is fixable and
  // a retry is the right next step; `provider doctor` names what to fix. Only a
  // success that cannot be read back, or a conflict, needs a person.
  if (rc === 2 || rc === 127) {
    return { state: 'retryable-failure', reason: `wrapper-refused(rc=${rc})`, remote: null }
  }
  return { state: 'retryable-failure', reason: `wrapper-failed(rc=${rc ?? 'none'})`, remote: null }
}

/** The failure exit code for a state: nothing here is ever silently successful. */
export function exitCodeFor(state: unknown): number {
  if (state === 'verified') return 0
  // A withdrawal that no code path can complete is a person's pending task, the
  // same class as a conflict.
  if (state === 'needs-review' || state === 'withdrawal-pending') return 3
  return 1
}
