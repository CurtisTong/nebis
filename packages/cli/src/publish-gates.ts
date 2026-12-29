/**
 * Publish policy, auto-merge and skill isolation gate validation.
 */
import os from 'node:os'

import { isAutoMergedProposal, knowledgeText } from './publish-render.js'
import { digestPinned, isolatedExecutor } from './risk.js'
import { findSecrets, scanProposalSecrets } from './secrets.js'
import { readReplayRun } from './store.js'
import { canonicalTeamPolicy, teamPolicyHash } from './team.js'
import { oneLine, sha256 } from './util.js'

/** One page of team knowledge is still a page; a claim that big is not a claim. */
const MAX_BODY_BYTES = 64 * 1024

/**
 * The team's publish policy, read from the merged config.
 *
 * Deliberately small: four switches and one deny list, all reviewable in the
 * committed `config.json`. There is no policy language to learn and no way for
 * Nebis to infer a rule the team did not write down. Every job records the
 * policy hash it was published under, so "which rules allowed this" is
 * answerable from the job itself even after the config changes.
 */
export function readPolicy(config: any = {}, teamState: any = null): any {
  const state = teamState ?? config?.__teamState ?? null
  if (state?.teamMode === true) {
    if (state.valid !== true) {
      const result = {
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
    const hash = state.policyHash ?? teamPolicyHash(policy)
    const result = {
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
    ? config.PUBLISH_DENY_PROJECTS.map((name: any) => String(name).trim()).filter(Boolean)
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

export function teamProblemText(problems: any) {
  const list = (Array.isArray(problems) ? problems : []).map((entry: any) =>
    oneLine(String(entry?.detail ?? entry?.kind ?? entry ?? 'invalid team manifest')),
  )
  return list.length > 0 ? list.join('; ') : 'invalid team manifest'
}

function replayExecutorOf(replay: any) {
  if (replay?.executor && typeof replay.executor === 'object' && !Array.isArray(replay.executor)) {
    return replay.executor
  }
  if (replay && (replay.executorType !== undefined || replay.image !== undefined)) {
    return {
      type: replay.executorType,
      ...(replay.image !== undefined ? { image: replay.image } : {}),
      ...(replay.network !== undefined ? { network: replay.network } : {}),
      ...(replay.mount !== undefined ? { mount: replay.mount } : {}),
      args: Array.isArray(replay.args) ? replay.args : [],
    }
  }
  return null
}

function executorSummary(executor: any) {
  if (!executor || typeof executor !== 'object') return 'executor=unrecorded'
  return `executor=${oneLine(executor.type ?? 'unrecorded')}, network=${oneLine(executor.network ?? 'unrecorded')}, mount=${oneLine(executor.mount ?? 'unrecorded')}`
}

export function eligibilityOf({
  proposal,
  policy,
  project,
  storeScope = 'project',
  text = knowledgeText(proposal),
  replay = null,
}: any) {
  const reasons: any[] = []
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
      ...scanProposalSecrets(proposal).map((finding: any) => finding.kind),
    ]),
  ]
  if (secretKinds.length > 0) reasons.push(`contains-secret(${secretKinds.join(', ')})`)
  return reasons
}

/** A path that names this machine is not knowledge the team can use. */
export function localPathIn(text: any) {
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
export function replayEvidenceOf({ proposal, storeScope, cwd, config = {} }: any) {
  const retentionDays = Number(config.REPLAY_RETENTION_DAYS) > 0 ? Number(config.REPLAY_RETENTION_DAYS) : 90
  const runId = proposal?.replay?.runId
  let run = null
  if (typeof runId === 'string' && runId !== '') {
    try {
      run = readReplayRun(storeScope, runId, { cwd })
    } catch {
      // An id the store refuses, or a run file that will not parse: either way the
      // evidence cannot be read, which is what the caller is asking.
      run = null
    }
  }
  const when = run === null ? NaN : Date.parse(run.finished ?? run.started ?? '')
  const executor =
    run && run.executor && typeof run.executor === 'object' && !Array.isArray(run.executor) ? run.executor : null
  return {
    found: run !== null,
    ageDays: Number.isFinite(when) ? Math.max(0, (Date.now() - when) / 86400000) : null,
    retentionDays,
    runId: run?.id ?? (typeof runId === 'string' ? runId : null),
    verdict: typeof run?.verdict === 'string' ? run.verdict : null,
    executor,
    executorType: typeof executor?.type === 'string' ? executor.type : null,
    image: typeof executor?.image === 'string' ? executor.image : null,
    network: typeof executor?.network === 'string' ? executor.network : null,
    mount: typeof executor?.mount === 'string' ? executor.mount : null,
  }
}

