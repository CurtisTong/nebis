/**
 * CLI commands for publishing and provider inspection.
 */
import path from 'node:path'

import { die, loadConfig, out, resolveContext, warn } from './cli-core.js'
import { NO_PROVIDER_MESSAGE, resolveRemoteProvider } from './remote-provider.js'
import { listProposals } from './store.js'
import type { CliFlags } from './types.js'
import { assertProposalId } from './validate.js'
import { nowIso, oneLine } from './util.js'
import { isPersonalScopeReason, publishItem, withPublishLock } from './publish-core.js'
import { readPolicy, teamProblemText, type PublishPolicy } from './publish-gates.js'
import {
  exitCodeFor,
  jobIntegrity,
  listJobs,
  planItem,
  readJob,
  saveJob,
  type PlanItem,
  type ProviderDoctorReport,
  type PublishJob,
  type VerifyResult,
} from './publish-plan.js'
import type { KnowledgeProposal } from './publish-render.js'

/** States a retry may act on: the failure is believed to be temporary. */
const RETRYABLE = new Set(['retryable-failure', 'sending'])

interface BrokenProposal {
  file: string
  bucket?: string | null
  message: string
}

interface UnreadableEntry {
  kind: string
  file: string
  message: string
}

interface SkippedEntry {
  proposalId: string | null
  state?: string
  reason: string
}

interface ReadyEntry {
  proposal: KnowledgeProposal
  item: PlanItem
  job: PublishJob | null
}

interface PublishRunResult {
  proposalId: string
  state: string
  reason: string | null
  slug: string | null
  refused?: string
  blocked?: string
}

interface RetryEntry {
  proposalId: string
  state: string
  reason: string | null
}

function policyLine(policy: PublishPolicy): string {
  const base = `policy: enabled=${policy.enabled} allowSkills=${policy.allowSkills} denyProjects=[${policy.denyProjects.join(', ')}] prefix=${policy.prefix} (${policy.hash})`
  return policy.teamInvalid ? `${base}\nteam-manifest-invalid(${teamProblemText(policy.teamProblems)})` : base
}

function itemLine(item: PlanItem, job: PublishJob | null = null): string {
  const where = job?.remote?.slug ? `  team:${job.remote.slug}` : ''
  const risk = item.risk ? `  risk=${item.risk}` : ''
  const why = item.reasons.length > 0 ? `  ${item.reasons.join(' ')}` : ''
  return `  ${item.proposalId}  ${String(job?.state ?? item.state).padEnd(18)} ${String(item.kind).padEnd(6)} ${item.slug}  hash ${item.bodyHash}${risk}${where}${why}`
}

function jobLines(job: PublishJob): string {
  return [
    `${job.proposalId}  ${job.state}  ${job.kind}  ${job.slug}`,
    `  hash: ${job.bodyHash}  idempotency: ${job.idempotencyKey}`,
    ...(job.reason ? [`  reason: ${oneLine(job.reason)}`] : []),
    ...(job.detail ? [`  detail: ${oneLine(job.detail)}`] : []),
    // `publish status` is where a team asks "what did we do that needed a human".
    // The list is short by construction (one entry per named reason).
    ...(Array.isArray(job.overrode) && job.overrode.length > 0
      ? [`  overrode: ${job.overrode.map((entry) => oneLine(entry)).join(', ')}`]
      : []),
    // A remote slug without a verification time is a page we found and did not
    // accept (a conflict). Saying "verified ?" there would be the false success
    // this line exists to prevent.
    ...(job.remote?.slug && job.remote?.verifiedAt
      ? [`  team: ${job.remote.slug}${job.remote.dedupedInto ? ' (semantic-dedup target, not the requested slug)' : ''}  verified ${job.remote.verifiedAt}`]
      : job.remote?.slug
        ? [`  conflict page: ${job.remote.slug}  (not verified; a person has to look)`]
        : []),
    // Which read confirmed it. `query` found the page and its body marker through
    // the same search members use; `listing` found it in the team's recent pages
    // updated at or after this attempt, which proves the write landed but not
    // what the body now says. A reader should not have to open the job file to
    // learn which of the two they are looking at.
    ...(job.remote?.verifiedAt
      ? [
          `  note: Nebis confirms the team side by reading it back (${
            job.remote.via === 'listing'
              ? `the team recent-page listing showed this slug updated at ${job.remote.updatedAt ?? 'the write'} — the write landed; the page body was not re-read`
              : 'the team search returned this page with its body marker'
          }); it does not infer the personal side from the wrapper exit code.`,
        ]
      : []),
    ...(job.state === 'withdrawal-pending'
      ? ['  withdrawal: the page is still readable in team search until a team admin removes it']
      : []),
    ...(job.attempts?.length ? [`  attempts: ${job.attempts.length} (last rc=${job.attempts.at(-1)!.rc ?? 'none'}, verify=${job.attempts.at(-1)!.verify ?? 'none'})`] : []),
  ].join('\n')
}

/* ----------------------------------------------------------------- commands */

export function cmdProvider(flags: CliFlags, args: string[], cwd: string) {
  const action = args[0] ?? 'list'
  const config = loadConfig(cwd)
  const active = resolveRemoteProvider({ config, env: process.env })

  if (action === 'list') {
    if (!active) {
      // Nothing configured is a state, not a crash: say how to configure one.
      warn(NO_PROVIDER_MESSAGE)
      out({ providers: [] }, flags.json, NO_PROVIDER_MESSAGE)
      return
    }
    // Only the configured provider is listed. There is no built-in backend to
    // put first, and no backend-specific status fields in this generic view.
    const detected = active.detect({ env: process.env })
    const provider = {
      id: detected.id ?? active.PROVIDER_ID,
      label: detected.label ?? active.LABEL,
      available: Boolean(detected.available),
      capabilities: active.CAPABILITIES,
      wrappers: detected.wrappers ?? null,
      routing: detected.routing ?? null,
      credentials: detected.credentials ?? null,
    }
    const command = provider.wrappers?.publish ?? provider.wrappers?.query ?? active.command ?? null
    const capabilities = Object.entries(provider.capabilities ?? {})
      .filter(([, value]) => value === true)
      .map(([key]) => key)
      .join(', ')
    const textLines = [
      `${oneLine(provider.id)}  ${oneLine(provider.label)}`,
      `  available:      ${provider.available ? 'yes' : 'no'}`,
      ...(command ? [`  command:        ${oneLine(command)}`] : []),
      ...(capabilities ? [`  capabilities:   ${oneLine(capabilities)}`] : []),
      '',
      `run \`nebis provider doctor ${oneLine(provider.id)}\` for the checks and their fixes`,
    ]
    out({ providers: [provider] }, flags.json, textLines.join('\n'))
    return
  }

  if (action === 'doctor') {
    if (!active) die(NO_PROVIDER_MESSAGE, 2)
    const requested = args[1]
    const id = requested ?? active.PROVIDER_ID
    if (id !== active.PROVIDER_ID) {
      die(`unknown provider: ${oneLine(id)} (configured: ${active.PROVIDER_ID})`, 2)
    }
    const report: ProviderDoctorReport = active.doctor({ probe: flags['no-probe'] !== true, env: process.env })
    const checks = Array.isArray(report.checks) ? report.checks : []
    const preflight = typeof report.preflight === 'boolean' ? report.preflight : Boolean(report.ok)
    const width = checks.reduce((max, check) => Math.max(max, oneLine(String(check.id ?? '')).length), 0)
    const text = [
      `provider: ${oneLine(report.provider)}  ${report.ok ? 'ok' : 'not ready'}`,
      `contract: ${oneLine(report.contract)}`,
      '',
      ...checks.map((check) => {
        const marker = check.status === 'ok' ? 'ok  ' : check.status === 'fail' ? 'FAIL' : check.status === 'warn' ? 'warn' : 'skip'
        return `${marker}  ${oneLine(String(check.id ?? '')).padEnd(width)}  ${oneLine(check.detail)}${check.fix ? `\n        fix: ${oneLine(check.fix)}` : ''}`
      }),
      '',
      preflight
        ? report.ok
          ? 'publishing is possible; `nebis publish` still verifies each page by reading its body marker and hash back (a recent-page listing alone is not verification)'
          : 'pre-flight would pass, so a publish would be attempted — but the team probe failed, so it could not be verified as published'
        : 'publishing would fail pre-flight; local capture, proposals and replay are unaffected',
    ].join('\n')
    out(report, flags.json, text)
    if (!report.ok) process.exitCode = 1
    return
  }

  die(`unknown provider command: ${oneLine(action)} (use list or doctor)`, 2)
}

export function cmdPublish(flags: CliFlags, args: string[], cwd: string) {
  const { scope, config, teamState } = resolveContext({ flags, cwd })
  const policy: PublishPolicy = readPolicy(config, teamState)
  const activeProvider = resolveRemoteProvider({ config, env: process.env })
  // The resolved provider is the only source of provider identity in payloads
  // and job records; with none configured it is `null` (and the actions that
  // need a remote provider refuse with NO_PROVIDER_MESSAGE before touching it).
  const providerId = activeProvider?.PROVIDER_ID ?? null
  const action = args[0] ?? 'status'

  if (action === 'status') {
    const { jobs, unreadable } = listJobs(scope, { cwd })
    const counts: Record<string, number> = {}
    for (const job of jobs) counts[job.state] = (counts[job.state] ?? 0) + 1
    // `status` is local; only `--verify` needs a remote provider to ask.
    if (flags.verify && !activeProvider) die(NO_PROVIDER_MESSAGE, 2)

    // `--verify` answers "is it still there", which the recorded state cannot:
    // a page can be deleted by a team admin, or a restore from backup can bring
    // back a `verified` that stopped being true. It is a read: nothing about the
    // job changes, so a stale record stays visible next to its current answer.
    const remoteNow = flags.verify
      ? jobs.map((job) => {
          // The recorded write time is still passed as a clue for providers,
          // but it is not evidence that the body is ours: a listing has no body
          // and is reported as unchecked rather than verified.
          const anchor = job.remote?.updatedAt ?? job.remote?.verifiedAt ?? null
          const now: VerifyResult = activeProvider!.verify({
            proposalId: job.proposalId,
            bodyHash: job.bodyHash,
            slug: job.slug,
            writtenAfter: anchor,
            env: process.env,
          })
          return {
            proposalId: job.proposalId,
            recorded: job.state,
            now: now.state,
            // Which read answered, when the answer came from a page: `query`
            // matched the body marker, `listing` only proved the page exists at
            // or after the recorded write. They are not the same claim.
            via: now.remote?.via ?? null,
            updatedAt: now.remote?.updatedAt ?? null,
            detail: now.detail,
            checkedAt: nowIso(),
          }
        })
      : []
    const nowById = new Map(remoteNow.map((entry) => [entry.proposalId, entry]))
    const gone = remoteNow.filter(
      (entry) => (entry.recorded === 'verified' || entry.recorded === 'withdrawal-pending') && (entry.now === 'missing' || entry.now === 'conflict'),
    )

    const payload = { provider: providerId, storeScope: scope, jobs, counts, unreadable, ...(flags.verify ? { remoteNow } : {}) }
    const text =
      jobs.length === 0
        ? 'no publish jobs yet — `nebis publish plan` shows what is eligible'
        : [
            ...jobs.flatMap((job) => {
              const now = nowById.get(job.proposalId)
              if (!now) return [jobLines(job)]
              const label =
                now.now === 'verified'
                  ? now.via === 'listing'
                    ? `still listed in the team brain (updated ${oneLine(now.updatedAt ?? 'at the recorded write')}; the body was not re-read)`
                    : 'still readable in the team brain'
                  : now.now === 'missing'
                    ? 'the team brain does not return it any more'
                    : now.now === 'conflict'
                      ? `a different page now answers to it (${oneLine(now.detail ?? 'conflict')})`
                      : `could not be checked (${oneLine(now.detail ?? 'unreachable')})`
              return [jobLines(job), `  remote now: ${label}`]
            }),
            '',
            `counts: ${Object.entries(counts).map(([state, n]) => `${state} ${n}`).join(', ')}`,
            ...(unreadable.length > 0 ? ['WARNING — unreadable job file(s):', ...unreadable.map((item) => `  ${oneLine(item.file)}  (${oneLine(item.message)})`)] : []),
            ...(gone.length > 0
              ? ['', `WARNING — ${gone.length} job(s) recorded as published are not verified now:`, ...gone.map((entry) => `  ${entry.proposalId}  recorded ${entry.recorded}, now ${entry.now}`)]
              : []),
          ].join('\n')
    out(payload, flags.json, text)
    // Without --verify this is a status read and exits 0. With it, a recorded
    // publication that is gone is exactly the thing a person has to act on.
    if (gone.length > 0) process.exitCode = 3
    return
  }

  if (action === 'plan') {
    const broken: BrokenProposal[] = []
    const onError = (err: unknown) => {
      const entry = err as BrokenProposal
      broken.push({ file: entry.file, bucket: entry.bucket ?? null, message: entry.message })
    }
    const sources = {
      merged: listProposals(scope, 'merged', { cwd, onError }),
      pending: listProposals(scope, 'pending', { cwd, onError }),
    }
    const { jobs, unreadable: brokenJobs } = listJobs(scope, { cwd })
    const unreadable = [
      ...broken.map((entry) => ({ kind: 'proposal', ...entry })),
      ...brokenJobs.map((entry) => ({ kind: 'job', file: entry.file, message: entry.message })),
    ]
    const byId = new Map(jobs.map((job) => [job.proposalId, job]))
    const items = sources.merged.map((proposal) => planItem({ proposal, bucket: 'merged', policy, cwd, storeScope: scope, config, providerId }))
    const pending = sources.pending
      .filter((proposal) => !byId.has(proposal.id))
      .map((proposal) => planItem({ proposal, bucket: 'pending', policy, cwd, storeScope: scope, config, providerId }))
    const payload = {
      provider: providerId,
      storeScope: scope,
      policy,
      items,
      // Pending proposals are listed as *not* eligible, because "publish plan"
      // is where a member looks to understand the gate, not only the queue.
      notApproved: pending,
      jobs,
      unreadable,
    }
    const text = [
      policyLine(policy),
      ...(items.length === 0 ? ['  (no merged proposals to publish)'] : []),
      ...items.map((item) => itemLine(item, byId.get(item.proposalId))),
      ...(pending.length > 0 ? ['', 'not approved yet (approve with `nebis proposal accept` first):', ...pending.map((item) => itemLine(item))] : []),
      ...(unreadable.length > 0
        ? ['', `WARNING — ${unreadable.length} file(s) could not be read and are not planned:`, ...unreadable.map((entry) => `  ${oneLine(entry.file)}  (${oneLine(entry.message)})`)]
        : []),
      '',
      'this is a plan: nothing was written. Add --write to `nebis publish <id>` to publish one.',
    ].join('\n')
    out(payload, flags.json, text)
    if (policy.teamInvalid) {
      warn(`team-manifest-invalid(${teamProblemText(policy.teamProblems)})`)
      process.exitCode = 3
    }
    return
  }

  if (action === 'all') {
    if (args.length > 1) die('publish all takes no proposal id; `nebis publish <id>` is the single-item form', 2)
    // Every override in this command exists because a person looked at one job.
    // A flag that applied it to everything would turn "I reviewed this one" into
    // "override whatever the loop finds", so the batch has no `--force` at all.
    if (flags.force) die('publish all never overrides anything; run `nebis publish <id> --write --force` for the item that needs a person', 2)
    // Planning is local; `--write` is the part that needs a remote provider.
    if (flags.write && !activeProvider) die(NO_PROVIDER_MESSAGE, 2)

    const broken: UnreadableEntry[] = []
    const merged = listProposals(scope, 'merged', {
      cwd,
      onError: (err: unknown) => {
        const entry = err as BrokenProposal
        broken.push({ kind: 'proposal', file: entry.file, message: entry.message })
      },
    })
    const { jobs, unreadable: brokenJobs } = listJobs(scope, { cwd })
    const unreadable: UnreadableEntry[] = [
      ...broken,
      ...brokenJobs.map((entry) => ({ kind: 'job', file: entry.file, message: entry.message })),
    ]
    const byId = new Map(jobs.map((job) => [job.proposalId, job]))
    // A job file nobody can read is not "no job": publishing on that basis could
    // write a second page for a proposal whose first one is already in the team.
    const unreadableIds = new Set(brokenJobs.map((entry) => path.basename(entry.file, '.json')))

    const ready: ReadyEntry[] = []
    const skipped: SkippedEntry[] = []
    const planned = merged
      .map((proposal) => ({ proposal, item: planItem({ proposal, bucket: 'merged', policy, cwd, storeScope: scope, config, providerId }) }))
      .sort((a, b) => a.item.proposalId.localeCompare(b.item.proposalId))
    for (const { proposal, item } of planned) {
      const id = item.proposalId
      const job = byId.get(id) ?? null
      // The local record is only taken at its word when it is self-consistent:
      // a `verified` job that names no page is exactly the shape `jobIntegrity`
      // exists to refuse, and a batch that skipped it as "already published"
      // would be trusting a file nobody can check.
      const integrity = job ? jobIntegrity(job, id) : { ok: true, reason: null }
      if (unreadableIds.has(id)) {
        skipped.push({
          proposalId: id,
          state: 'unreadable',
          reason: 'job-unreadable: the local job file could not be read, so whether it was already published is unknown',
        })
      } else if (!integrity.ok) {
        skipped.push({
          proposalId: id,
          state: 'unreadable',
          reason: `job-inconsistent: ${integrity.reason}; the local record cannot be trusted, so a person has to look`,
        })
      } else if (item.reasons.length > 0) {
        skipped.push({ proposalId: id, state: item.state, reason: item.reasons.join(' ') })
      } else if (job?.state === 'verified') {
        // Whether the page is still there is `publish status --verify`'s question.
        skipped.push({
          proposalId: id,
          state: 'verified',
          reason:
            job.bodyHash === item.bodyHash
              ? 'already-verified (run `nebis publish status --verify` to check it is still there)'
              : 'body-changed-since-publish: the knowledge changed after it was published; a person decides',
        })
      } else if (job?.state === 'needs-review' || job?.state === 'withdrawal-pending') {
        skipped.push({ proposalId: id, state: job.state, reason: oneLine(job.reason ?? 'waiting on a person') })
      } else {
        ready.push({ proposal, item, job })
      }
    }

    const unreadableLines = () =>
      unreadable.length > 0
        ? ['', `WARNING — ${unreadable.length} file(s) could not be read:`, ...unreadable.map((entry) => `  ${oneLine(entry.file)}  (${oneLine(entry.message)})`)]
        : []
    const skippedLines = () =>
      skipped.length > 0
        ? ['', 'skipped:', ...skipped.map((entry) => `  ${entry.proposalId ?? '(no id)'}  skipped: ${oneLine(entry.reason)}`)]
        : []

    if (!flags.write) {
      const payload = {
        provider: providerId,
        storeScope: scope,
        policy,
        write: false,
        ready: ready.map(({ item, job }) => ({
          proposalId: item.proposalId,
          kind: item.kind,
          slug: item.slug,
          bodyHash: item.bodyHash,
          risk: item.risk,
          project: item.project,
          job: job?.state ?? null,
        })),
        skipped,
        unreadable,
      }
      const text = [
        policyLine(policy),
        ...(ready.length === 0 ? ['  (nothing is ready to publish)'] : ready.map(({ item, job }) => itemLine(item, job))),
        ...skippedLines(),
        ...unreadableLines(),
        '',
        'this is a plan: nothing was written. Add --write to publish them, one at a time, each under its own lock.',
      ].join('\n')
      out(payload, flags.json, text)
      if (policy.teamInvalid) {
        warn(`team-manifest-invalid(${teamProblemText(policy.teamProblems)})`)
        process.exitCode = 3
      }
      return
    }

    const results: PublishRunResult[] = []
    for (const [index, { proposal, item }] of ready.entries()) {
      const outcome = publishItem({ scope, cwd, proposal, item, policy, provider: activeProvider!, auto: true })
      if (outcome.busy) {
        skipped.push({
          proposalId: item.proposalId,
          state: 'in-progress',
          reason: 'publish-in-progress (another Nebis process has this job)',
        })
        continue
      }
      const entry = {
        proposalId: item.proposalId,
        state: outcome.job.state,
        reason: outcome.job.reason ?? null,
        slug: outcome.job.remote?.slug ?? null,
        ...(outcome.refused ? { refused: outcome.refused } : {}),
        ...(outcome.blocked ? { blocked: outcome.blocked.reason } : {}),
      }
      results.push(entry)
      // A batch can take minutes. Progress goes to stderr, which `--json` does
      // not own, so a script reading stdout still gets one document at the end.
      warn(`publish all: ${index + 1}/${ready.length} ${item.proposalId} ${entry.state}`)
    }

    const payload = { provider: providerId, storeScope: scope, policy, write: true, results, skipped, unreadable }
    const lines: string[] = []
    if (results.length === 0) lines.push('nothing was published')
    else {
      lines.push(
        ...results.map(
          (entry) =>
            `  ${entry.proposalId}  ${entry.state}${entry.slug ? `  team:${entry.slug}` : ''}${entry.reason ? `  ${oneLine(entry.reason)}` : ''}`,
        ),
      )
    }
    lines.push(...skippedLines(), ...unreadableLines())
    if (results.length > 0) {
      const counts: Record<string, number> = {}
      for (const entry of results) counts[entry.state] = (counts[entry.state] ?? 0) + 1
      lines.push(
        '',
        `counts: ${Object.entries(counts).map(([state, n]) => `${state} ${n}`).join(', ')}`,
        'anything retryable is listed by `nebis publish status`; `nebis publish retry --all` retries it',
      )
    }
    out(payload, flags.json, lines.join('\n'))

    let code = 0
    for (const entry of results) code = Math.max(code, exitCodeFor(entry.state))
    // Nothing attempted and something a person has to look at is not a clean
    // sweep; something attempted and verified is, even if another item waits.
    const waitingOnPerson =
      policy.teamInvalid ||
      unreadable.length > 0 ||
      skipped.some(
        (entry) =>
          entry.state === 'needs-review' ||
          entry.state === 'withdrawal-pending' ||
          entry.state === 'unreadable' ||
          String(entry.reason).startsWith('body-changed-since-publish'),
      )
    if (results.length === 0 && waitingOnPerson) code = 3
    if (code !== 0) process.exitCode = code
    return
  }

  if (action === 'retry') {
    const { jobs, unreadable } = listJobs(scope, { cwd })
    const targetId = args[1]
    if (!targetId && !flags.all) die('publish retry requires a proposal id or --all', 2)
    // `retry <id> --all` used to retry everything and silently ignore the id.
    if (targetId && flags.all) die('publish retry takes a proposal id or --all, not both', 2)
    if (!activeProvider) die(NO_PROVIDER_MESSAGE, 2)
    if (targetId) {
      assertIdOrDie(targetId)
      const job = jobs.find((entry) => entry.proposalId === targetId)
      if (!job) die(`no publish job for ${targetId}; run \`nebis publish plan\``, 2)
      if (!RETRYABLE.has(job.state)) die(`${targetId} is ${job.state}; only retryable-failure and interrupted sending jobs are retried`, 3)
    }
    const candidates = flags.all ? jobs.filter((job) => RETRYABLE.has(job.state)) : jobs.filter((job) => job.proposalId === targetId)
    if (candidates.length === 0) {
      const payload = {
        provider: providerId,
        storeScope: scope,
        retried: [],
        skipped: [
          ...jobs.map((job) => ({ proposalId: job.proposalId, state: job.state, reason: 'not-retryable' })),
          ...unreadable.map((entry) => ({ proposalId: null, state: 'unreadable', reason: oneLine(entry.message) })),
        ],
      }
      out(payload, flags.json, jobs.length === 0 ? 'no publish jobs to retry' : 'nothing to retry — every job is verified, waiting on a person, or settled')
      // A job file nobody can read is work a person has to do; returning 0 would
      // let `retry --all` in a script look like a clean sweep.
      if (unreadable.length > 0) process.exitCode = 3
      return
    }
    const merged = new Map(listProposals(scope, 'merged', { cwd, onError: () => {} }).map((proposal) => [proposal.id, proposal]))
    const retried: RetryEntry[] = []
    const skipped: SkippedEntry[] = unreadable.map((entry) => ({ proposalId: null, state: 'unreadable', reason: oneLine(entry.message) }))
    for (const job of candidates) {
      const proposal = merged.get(job.proposalId)
      if (!proposal) {
        skipped.push({ proposalId: job.proposalId, reason: 'proposal-is-no-longer-merged' })
        continue
      }
      const item = planItem({ proposal, bucket: 'merged', policy, cwd, storeScope: scope, config, providerId })
      if (item.reasons.length > 0) {
        skipped.push({ proposalId: job.proposalId, reason: item.reasons.join(' ') })
        continue
      }
      const outcome = publishItem({ scope, cwd, proposal, item, policy, provider: activeProvider!, auto: true })
      if (outcome.busy) {
        skipped.push({ proposalId: job.proposalId, reason: 'publish-in-progress (another Nebis process has this job)' })
        continue
      }
      retried.push({ proposalId: job.proposalId, state: outcome.job.state, reason: outcome.job.reason ?? null })
    }
    const payload = { provider: providerId, storeScope: scope, retried, skipped }
    const text = [
      ...retried.map((entry) => `  ${entry.proposalId}  ${entry.state}${entry.reason ? `  ${oneLine(entry.reason)}` : ''}`),
      ...skipped.map((entry) => `  ${entry.proposalId}  skipped: ${oneLine(entry.reason)}`),
      retried.length === 0 ? 'nothing was retried' : '',
    ]
      .filter((line) => line !== '')
      .join('\n')
    out(payload, flags.json, text)
    if (retried.some((entry) => exitCodeFor(entry.state) !== 0)) process.exitCode = 1
    else if (retried.length === 0 && skipped.length > 0) process.exitCode = 3
    return
  }

  if (action === 'withdraw') {
    const id = args[1]
    if (!id) die('publish withdraw requires a proposal id', 2)
    assertIdOrDie(id)
    if (!activeProvider) die(NO_PROVIDER_MESSAGE, 2)
    const job = readJob(scope, id, { cwd })
    if (!job) die(`no publish job for ${id}; nothing has been published`, 2)
    if (!['verified', 'withdrawal-pending'].includes(job.state)) {
      die(`${id} is ${job.state}; only a verified publication can be withdrawn`, 3)
    }
    const capability = activeProvider.withdraw({ proposalId: id, slug: job.remote?.slug ?? job.slug, env: process.env })
    const locked = withPublishLock(scope, id, cwd, () =>
      saveJob(
        scope,
        {
          ...job,
          state: 'withdrawal-pending',
          withdraw: {
          requestedAt: job.withdraw?.requestedAt ?? nowIso(),
          supported: capability.supported,
          detail: capability.detail,
          remoteCapability: capability.remoteCapability ?? null,
        },
        },
        { cwd },
      ),
    )
    if (locked.busy) die(`${id} is being published right now; wait for that run to finish before withdrawing it`, 3)
    const next = locked.value
    const payload = {
      provider: providerId,
      storeScope: scope,
      proposalId: id,
      state: next.state,
      supported: capability.supported,
      detail: capability.detail,
      remote: next.remote ?? null,
    }
    const text = [
      `${id}  ${next.state}`,
      `  team: ${next.remote?.slug ?? '(unknown slug)'}  still readable in team search`,
      `  ${capability.detail}`,
      ...(capability.remoteCapability
        ? [`  the platform can do it: MCP ${capability.remoteCapability.tool} is a ${capability.remoteCapability.kind} delete, restorable for ${capability.remoteCapability.restorableForHours}h via ${capability.remoteCapability.restoreTool}`]
        : []),
      '  ask a team admin to remove the page, then keep this state as the local record that it is outstanding',
    ].join('\n')
    out(payload, flags.json, text)
    // Nothing was withdrawn remotely; saying "ok" would be the exact false
    // success this command exists to avoid.
    process.exitCode = 3
    return
  }

  // A proposal id: plan it, and write only with --write.
  const id = action
  assertIdOrDie(id)
  const buckets = ['merged', 'pending', 'rejected', 'rolled_back']
  const found = buckets
    .flatMap((bucket) => listProposals(scope, bucket, { cwd }).map((proposal) => ({ proposal, bucket })))
    .find((entry) => entry.proposal.id === id)
  if (!found) die(`no proposal ${id} in ${scope} scope; run \`nebis proposal list\``, 2)
  const item = planItem({ proposal: found.proposal, bucket: found.bucket, policy, cwd, storeScope: scope, config, providerId })
  const job = readJob(scope, id, { cwd })

  if (!flags.write) {
    const payload = { provider: providerId, storeScope: scope, policy, item, job, write: false }
    const text = [
      `${item.proposalId}  ${item.state}  ${item.kind}  ${item.slug}`,
      `  hash:        ${item.bodyHash}`,
      `  risk:        ${item.risk ?? '(unrecorded)'}`,
      `  idempotency: ${item.idempotencyKey}`,
      `  project:     ${item.project.name ?? '(none)'}  ${item.project.id}`,
      `  ${policyLine(policy)}`,
      ...(item.reasons.length > 0 ? [`  refused:     ${item.reasons.join(' ')}`] : ['  checks:      all publish-policy checks passed']),
      ...(job ? [`  job:         ${job.state}${job.reason ? ` (${oneLine(job.reason)})` : ''}`] : []),
      '',
      item.reasons.length === 0
        ? 'dry run: nothing was written. Add --write to publish it.'
        : found.bucket === 'merged' && item.reasons.every(isPersonalScopeReason)
          ? 'this personal-scope proposal has no project of origin; after reviewing it for team sharing, re-run with --write --force to publish it as project: global'
          : 'this proposal cannot be published as it stands',
    ].join('\n')
    out(payload, flags.json, text)
    if (policy.teamInvalid) {
      warn(`team-manifest-invalid(${teamProblemText(policy.teamProblems)})`)
      process.exitCode = 3
    }
    return
  }

  if (found.bucket !== 'merged') die(`${id} is ${found.bucket}; only a merged (approved) proposal can be published`, 3)
  // An explicit single-proposal `--write --force` may override `personal-scope`
  // for cross-project tool guidance or non-git user assets, while keeping all
  // other policy fences (local paths, private projects, skills switch, body
  // limits, approval state) non-overridable.
  const policyOverrides = flags.force === true ? item.reasons.filter(isPersonalScopeReason) : []
  const blockingReasons = flags.force === true ? item.reasons.filter((reason) => !isPersonalScopeReason(reason)) : item.reasons
  if (blockingReasons.length > 0) die(`${id} refused by the publish policy: ${blockingReasons.join(' ')}`, 3)
  if (!activeProvider) die(NO_PROVIDER_MESSAGE, 2)

  const outcome = publishItem({
    scope,
    cwd,
    proposal: found.proposal,
    item,
    policy,
    provider: activeProvider,
    force: flags.force === true,
    policyOverrides,
  })
  if (outcome.busy) {
    die(`${id} is already being published by another Nebis process; wait for it to finish and re-run \`publish ${id}\``, 1)
  }
  const payload = {
    provider: providerId,
    storeScope: scope,
    policy,
    item,
    write: true,
    state: outcome.job.state,
    reason: outcome.job.reason ?? null,
    remote: outcome.job.remote ?? null,
    wrapper: outcome.result
      ? { rc: outcome.result.rc, timedOut: outcome.result.timedOut, durationMs: outcome.result.durationMs, stderrTail: outcome.result.stderrTail || null }
      : null,
    alreadyVerified: Boolean(outcome.alreadyVerified),
    job: outcome.job,
  }
  const text = [
    ...jobLines(outcome.job).split('\n'),
    ...(outcome.result ? [`  wrapper: rc=${outcome.result.rc ?? 'none'}${outcome.result.timedOut ? ' (timed out)' : ''} in ${outcome.result.durationMs}ms`] : []),
    ...(outcome.refused && /^(needs-review|remote-drift-pending)\(/.test(String(outcome.refused)) && !outcome.result
      ? [
          '',
          `this job is waiting on a person: ${oneLine(String(outcome.refused))}`,
          `re-run \`nebis publish ${id} --write --force\` once you have dealt with it; the job records that the reason was overridden`,
        ]
      : []),
    ...(outcome.drift && !outcome.result
      ? [
          '',
          `the team brain does not return this page any more (${outcome.drift.state}); the local record said verified, and a record is a fact about a moment, not a promise about now`,
          `re-run \`nebis publish ${id} --write --force\` to put it back — that is a person deciding to overwrite, and the job records that it was an override`,
        ]
      : []),
    ...(outcome.blocked ? ['', `blocked before writing: ${outcome.blocked.detail}`, 'local capture, proposals and replay are unaffected'] : []),
  ].join('\n')
  out(payload, flags.json, text)
  const code = exitCodeFor(outcome.job.state)
  if (code !== 0) process.exitCode = code
}

function assertIdOrDie(id: string) {
  try {
    assertProposalId(id)
  } catch (err) {
    die((err as Error).message, 2)
  }
}
