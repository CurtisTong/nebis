/**
 * Publish policy, auto-merge and skill isolation gate validation.
 */
import os from 'node:os'

import { isAutoMergedProposal, knowledgeText, type KnowledgeProposal } from './publish-render.js'
import { digestPinned, isolatedExecutor } from './risk.js'
import { findSecrets, scanProposalSecrets } from './secrets.js'
import { readReplayRun } from './store.js'
import { canonicalTeamPolicy, teamPolicyHash, type TeamStateInput } from './team.js'
import { oneLine, sha256 } from './util.js'

/** One page of team knowledge is still a page; a claim that big is not a claim. */
const MAX_BODY_BYTES = 64 * 1024

/** The publish policy resolved from local config or the team manifest. */
export interface PublishPolicy {
  enabled: boolean
  allowSkills: boolean
  denyProjects: string[]
  prefix: string
  type: string
  hash: string | null
  policyHash: string | null
  requireIsolation: boolean
  requireImageDigest: boolean
  autoMergeMemoryAdd: boolean
  source: 'team' | 'local'
  teamInvalid?: boolean
  teamProblems?: unknown[]
  teamInvalidReason?: string
  teamRoot?: string
  [key: string]: unknown
}

/** A project identity as the publish gates read it. */
export interface EligibilityProject {
  name?: string | null
  id?: string
  root?: string | null
}

/** Replay evidence for the skill a proposal cites. */
export interface ReplayEvidence {
  found: boolean
  ageDays: number | null
  retentionDays: number
  runId: string | null
  verdict: string | null
  executor: ReplayExecutor | null
  executorType: string | null
  image: string | null
  network: string | null
  mount: string | null
  [key: string]: unknown
}

export interface ReplayExecutor {
  type?: unknown
  image?: unknown
  network?: unknown
  mount?: unknown
  args?: unknown
  [key: string]: unknown
}

interface ReplayRecord {
  executor?: unknown
  executorType?: unknown
  image?: unknown
  network?: unknown
  mount?: unknown
  args?: unknown
  runId?: unknown
  finished?: unknown
  started?: unknown
  id?: unknown
  verdict?: unknown
  [key: string]: unknown
}

export interface EligibilityInput {
  proposal?: KnowledgeProposal | null
  policy: PublishPolicy
  project?: EligibilityProject | null
  storeScope?: string
  text?: unknown
  replay?: ReplayEvidence | null
}

export interface ReplayEvidenceInput {
  proposal?: KnowledgeProposal | null
  storeScope: string
  cwd: string
  config?: Record<string, unknown>
}

/**
 * The team's publish policy, read from the merged config.
 *
 * Deliberately small: four switches and one deny list, all reviewable in the
 * committed `config.json`. There is no policy language to learn and no way for
 * Nebis to infer a rule the team did not write down. Every job records the
 * policy hash it was published under, so "which rules allowed this" is
 * answerable from the job itself even after the config changes.
 */
export function readPolicy(config: Record<string, unknown> = {}, teamState: TeamStateInput | null = null): PublishPolicy {
  const rawState = teamState ?? config?.__teamState ?? null
  const state = rawState as TeamStateInput | null
  if (state?.teamMode === true) {
    if (state.valid !== true) {
      const result: PublishPolicy = {
        enabled: false,
        allowSkills: false,
        denyProjects: [],
        prefix: 'nebis',
        type: 'convention',
        hash: null,
        policyHash: null,
        requireIsolation: true,
        requireImageDigest: true,
        autoMergeMemoryAdd: false,
        source: 'team',
        teamInvalid: true,
        teamProblems: Array.isArray(state.problems) ? state.problems : [],
        teamInvalidReason: `team-manifest-invalid(${teamProblemText(state.problems)})`,
      }
      if (typeof state.root === 'string' && state.root !== '') {
        Object.defineProperty(result, 'teamRoot', { value: state.root, enumerable: false })
      }
      return result
    }
    const policy = canonicalTeamPolicy(state.policy ?? {})
    const hash = (state.policyHash as string | null | undefined) ?? teamPolicyHash(policy)
    const result: PublishPolicy = {
      enabled: policy.publish.enabled,
      allowSkills: policy.publish.allowSkills,
      denyProjects: [...policy.publish.denyProjects],
      prefix: policy.publish.slugPrefix,
      type: 'convention',
      hash,
      policyHash: hash,
      requireIsolation: policy.replay.requireIsolation,
      requireImageDigest: policy.replay.requireImageDigest,
      autoMergeMemoryAdd: policy.autoMergeMemoryAdd,
      source: 'team',
    }
    if (typeof state.root === 'string' && state.root !== '') {
      Object.defineProperty(result, 'teamRoot', { value: state.root, enumerable: false })
    }
    return result
  }
  const enabled = config.PUBLISH_ENABLED !== false
  const allowSkills = config.PUBLISH_ALLOW_SKILLS === true
  const denyProjects = Array.isArray(config.PUBLISH_DENY_PROJECTS)
    ? config.PUBLISH_DENY_PROJECTS.map((name: unknown) => String(name).trim()).filter(Boolean)
    : []
  const prefix = /^[a-z0-9][a-z0-9-]*$/.test(String(config.PUBLISH_SLUG_PREFIX ?? ''))
    ? String(config.PUBLISH_SLUG_PREFIX)
    : 'nebis'
  const type = 'convention'
  const hash = sha256(JSON.stringify({ enabled, allowSkills, denyProjects: [...denyProjects].sort(), prefix })).slice(0, 12)
  const requireIsolation = config.REPLAY_REQUIRE_ISOLATION === true
  const requireImageDigest = config.REPLAY_REQUIRE_IMAGE_DIGEST === true
  const autoMergeMemoryAdd = config.AUTO_MERGE_MEMORY_ADD === true
  const policyHash = sha256(
    JSON.stringify({
      enabled,
      allowSkills,
      denyProjects: [...denyProjects].sort(),
      prefix,
      requireIsolation,
      requireImageDigest,
      autoMergeMemoryAdd,
    }),
  )
  return {
    enabled,
    allowSkills,
    denyProjects,
    prefix,
    type,
    hash,
    policyHash,
    requireIsolation,
    requireImageDigest,
    autoMergeMemoryAdd,
    source: 'local',
  }
}

/* ------------------------------------------------------- project identity */

/**
 * A project's name and a stable id that is not a local path.
 *
 * `project:` is the field the platform's own private-project list matches, so it
 * has to be the repository name. The stable id is a hash, because the absolute
 * path a proposal remembers is exactly what must not reach shared storage — and
 * two members who cloned the same repo under different directory names should
 * still agree on the id.
 */

export function teamProblemText(problems: unknown): string {
  const list = (Array.isArray(problems) ? problems : []).map((entry: unknown) => {
    const item = entry as { detail?: unknown; kind?: unknown } | null | undefined
    return oneLine(String(item?.detail ?? item?.kind ?? entry ?? 'invalid team manifest'))
  })
  return list.length > 0 ? list.join('; ') : 'invalid team manifest'
}

function replayExecutorOf(replay: unknown): ReplayExecutor | null {
  const record = replay as ReplayRecord | null | undefined
  if (record?.executor && typeof record.executor === 'object' && !Array.isArray(record.executor)) {
    return record.executor as ReplayExecutor
  }
  if (record && (record.executorType !== undefined || record.image !== undefined)) {
    return {
      type: record.executorType,
      ...(record.image !== undefined ? { image: record.image } : {}),
      ...(record.network !== undefined ? { network: record.network } : {}),
      ...(record.mount !== undefined ? { mount: record.mount } : {}),
      args: Array.isArray(record.args) ? record.args : [],
    }
  }
  return null
}

function executorSummary(executor: unknown): string {
  if (!executor || typeof executor !== 'object') return 'executor=unrecorded'
  const record = executor as ReplayExecutor
  return `executor=${oneLine(record.type ?? 'unrecorded')}, network=${oneLine(record.network ?? 'unrecorded')}, mount=${oneLine(record.mount ?? 'unrecorded')}`
}

export function eligibilityOf({
  proposal,
  policy,
  project,
  storeScope = 'project',
  text = knowledgeText(proposal),
  replay = null,
}: EligibilityInput): string[] {
  const reasons: string[] = []
  if (policy.teamInvalid) reasons.push(`team-manifest-invalid(${teamProblemText(policy.teamProblems)})`)
  if (!policy.enabled) reasons.push('publishing-disabled(PUBLISH_ENABLED=false)')
  if (policy.source === 'team' && isAutoMergedProposal(proposal)) {
    reasons.push('auto-merged-not-human-approved(re-record or accept manually before publishing to team)')
  }
  if (proposal?.scope === 'skill') {
    if (!policy.allowSkills) reasons.push('skills-not-enabled(PUBLISH_ALLOW_SKILLS=false)')
    if (!proposal.replay || typeof proposal.replay !== 'object') reasons.push('skill-without-replay-gate')
    // The gate was believed; this asks whether its evidence still exists and is
    // still inside the window the store keeps runs for. A page presenting a skill
    // as measured, backed by a run that retention has already removed, is a claim
    // nobody can check any more. Only when skills are allowed at all: otherwise
    // the member fixes a replay and is still stopped by the switch, and the extra
    // reason sends them to the wrong place.
    if (policy.allowSkills) {
      if (replay === null || replay === undefined) {
        // `planItem` always looks; a caller that does not would silently skip the
        // check, and a policy that says "publishable" without looking is the answer
        // this exists to prevent.
        reasons.push('skill-replay-unchecked(no lookup was made)')
      } else if (replay.found !== true) {
        reasons.push('skill-replay-missing(the cited run is no longer stored)')
      } else if (typeof replay.ageDays === 'number' && replay.ageDays > replay.retentionDays) {
        reasons.push(
          `skill-replay-expired(${Math.floor(replay.ageDays)}d > REPLAY_RETENTION_DAYS ${replay.retentionDays}d)`,
        )
      } else {
        const executor = replayExecutorOf(replay)
        if (
          policy.source === 'team'
            ? replay.verdict !== 'improved'
            : typeof replay.verdict === 'string' && replay.verdict !== 'improved'
        ) {
          reasons.push(`skill-replay-not-improved(verdict=${oneLine(replay.verdict ?? 'missing')})`)
        }
        if (policy.requireIsolation === true && !isolatedExecutor(executor)) {
          reasons.push(`skill-replay-not-isolated(${executorSummary(executor)})`)
        }
        if (
          policy.requireIsolation === true &&
          policy.requireImageDigest === true &&
          !digestPinned(executor)
        ) {
          reasons.push(`skill-replay-no-image-digest(image=${oneLine(executor?.image ?? 'none')})`)
        }
      }
    }
  } else if (proposal?.scope !== 'memory') {
    reasons.push(`unsupported-kind(${oneLine(proposal?.scope ?? '?')})`)
  }
  // A user-scope claim has no single project, and the page's `project:` field is
  // what the platform's private-project list matches. Guessing a repository from
  // the current directory would put the wrong origin on team knowledge.
  // A personal claim with no project of origin cannot be checked against a
  // team's private-project list, and "personal content" is exactly what V1 must
  // not publish. A claim whose origin is known is fine — it is work knowledge.
  if (storeScope === 'user' && proposal?.scope === 'memory' && !project?.root) {
    reasons.push('personal-scope(the claim names no project of origin)')
  }
  if (String(text ?? '').trim() === '') reasons.push('empty-body')
  if (Buffer.byteLength(String(text ?? ''), 'utf8') > MAX_BODY_BYTES) reasons.push('body-too-large')
  if (project?.name && policy.denyProjects.includes(project.name)) reasons.push(`private-project(${project.name})`)
  const leaked = localPathIn(text)
  if (leaked) reasons.push(`contains-local-path(${leaked})`)
  const secretKinds = [
    ...new Set([
      ...findSecrets(String(text ?? '')),
      ...scanProposalSecrets(proposal).map((finding) => finding.kind),
    ]),
  ]
  if (secretKinds.length > 0) reasons.push(`contains-secret(${secretKinds.join(', ')})`)
  return reasons
}

/** A path that names this machine is not knowledge the team can use. */
export function localPathIn(text: unknown): string | null {
  const value = String(text ?? '')
  const home = os.homedir()
  if (home && home.length > 1 && value.includes(home)) return home
  // A path is a path whatever precedes it: Chinese prose puts no space before
  // `/Users/...`, and the old boundary `(?:^|[\s"'(=\`])` let that through.
  // Only ASCII path/URL characters are excluded as a prefix, so a URL path such
  // as `example.test/home/x` is not read as a local path while `见/Users/alice` is.
  const posix = /(?:(?:file:\/\/\/?)|(?<![A-Za-z0-9_.:\/-]))(\/(?:Users|home|Volumes|private|tmp|var)\/[^\s"'`)]*)/.exec(value)
  if (posix) return posix[1]
  // Any drive-letter absolute path, with either separator, not only \Users\.
  const windows = /(?<![A-Za-z0-9_.])([A-Za-z]:[\\/][^\s"'`)]*)/.exec(value)
  return windows ? windows[1] : null
}

/**
 * One proposal, ready to plan or publish.
 *
 * `state` is where the proposal stands in the kernel (`approved` only when it
 * is in `merged/`), while `reasons` is what the policy says about publishing it.
 * They are separate because "not approved" and "approved but not publishable"
 * send the member to different places.
 */
/**
 * What the store can still say about the run a skill proposal cites.
 *
 * `found`: the run file is in the store. `ageDays`: how long ago it finished,
 * or null when it cannot say. `retentionDays`: the window `gc` prunes runs
 * against, so "too old to check" and "gone" are the same answer the store gives.
 */
export function replayEvidenceOf({ proposal, storeScope, cwd, config = {} }: ReplayEvidenceInput): ReplayEvidence {
  const retentionDays = Number(config.REPLAY_RETENTION_DAYS) > 0 ? Number(config.REPLAY_RETENTION_DAYS) : 90
  const runId = (proposal?.replay as ReplayRecord | null | undefined)?.runId
  let run: unknown = null
  if (typeof runId === 'string' && runId !== '') {
    try {
      run = readReplayRun(storeScope, runId, { cwd })
    } catch {
      // An id the store refuses, or a run file that will not parse: either way the
      // evidence cannot be read, which is what the caller is asking.
      run = null
    }
  }
  const runRecord = run as ReplayRecord | null
  const when = run === null ? NaN : Date.parse((runRecord!.finished ?? runRecord!.started ?? '') as string)
  const executor =
    runRecord && runRecord.executor && typeof runRecord.executor === 'object' && !Array.isArray(runRecord.executor)
      ? (runRecord.executor as ReplayExecutor)
      : null
  const runRunId = runRecord?.id as string | null | undefined
  const runVerdict = runRecord?.verdict
  return {
    found: run !== null,
    ageDays: Number.isFinite(when) ? Math.max(0, (Date.now() - when) / 86400000) : null,
    retentionDays,
    runId: runRunId ?? (typeof runId === 'string' ? runId : null),
    verdict: typeof runVerdict === 'string' ? runVerdict : null,
    executor,
    executorType: typeof executor?.type === 'string' ? executor.type : null,
    image: typeof executor?.image === 'string' ? executor.image : null,
    network: typeof executor?.network === 'string' ? executor.network : null,
    mount: typeof executor?.mount === 'string' ? executor.mount : null,
  }
}
