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

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { NO_PROVIDER_MESSAGE, resolveRemoteProvider } from './remote-provider.mjs'
import { die, loadConfig, out, resolveContext, warn } from './cli-core.mjs'
import { layout, listProposals, readMemory, readReplayRun } from './store.mjs'
import { assertProposalId } from './validate.mjs'
import { findSecrets, scanProposalSecrets } from './secrets.mjs'
import { digestPinned, isolatedExecutor } from './risk.mjs'
import { canonicalTeamPolicy, teamPolicyHash } from './team.mjs'
import { acquireFileLock, appendJsonl, ensureDir, exists, nowIso, oneLine, readJson, sha256, writeJson } from './util.mjs'
import { findProjectRoot } from './scope.mjs'

export const SCHEMA = 1
/** One page of team knowledge is still a page; a claim that big is not a claim. */
const MAX_BODY_BYTES = 64 * 1024
/** Two consecutive query misses is a pattern, not indexing lag. */
const VERIFY_MISSES_BEFORE_REVIEW = 2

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

export const STATES = [
  'approved',
  'queued',
  'sending',
  'verified',
  'retryable-failure',
  'needs-review',
  'withdrawal-pending',
]

/** States a retry may act on: the failure is believed to be temporary. */
const RETRYABLE = new Set(['retryable-failure', 'sending'])

/* --------------------------------------------------------------- the policy */

/**
 * The team's publish policy, read from the merged config.
 *
 * Deliberately small: four switches and one deny list, all reviewable in the
 * committed `config.json`. There is no policy language to learn and no way for
 * Nebis to infer a rule the team did not write down. Every job records the
 * policy hash it was published under, so "which rules allowed this" is
 * answerable from the job itself even after the config changes.
 */
export function readPolicy(config = {}, teamState = null) {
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
    ? config.PUBLISH_DENY_PROJECTS.map((name) => String(name).trim()).filter(Boolean)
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
export function projectIdentity({ cwd = process.cwd(), home = os.homedir(), root = null, fallbackToCwd = true } = {}) {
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
function looksLikeProject(root) {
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
function memoryOrigin(scope, proposalId, cwd) {
  try {
    return readMemory(scope, { cwd }).find((row) => row && row.proposal === proposalId)?.project ?? null
  } catch {
    return null
  }
}

/** The origin URL, so the id survives a re-clone into another directory. */
function gitRemote(root) {
  try {
    const text = fs.readFileSync(path.join(root, '.git', 'config'), 'utf8')
    const match = /\[remote "origin"\][^\[]*?url\s*=\s*(\S+)/.exec(text)
    return match ? match[1].trim() : null
  } catch {
    return null
  }
}

function hexHead(value) {
  const text = String(value ?? '').trim()
  return /^[0-9a-f]{40}$/i.test(text) ? text.toLowerCase() : null
}

function gitCommonDir(gitDir) {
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
export function readGitHead(repoRoot) {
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

/* ------------------------------------------------------------ the knowledge */

/** The text that becomes the page body: a claim, or the skill's candidate body. */
export function knowledgeText(proposal) {
  if (!proposal || typeof proposal !== 'object') return ''
  if (proposal.scope === 'skill') return String(proposal.patch?.after ?? '')
  return String(proposal.claim ?? '')
}

/** One line that can be a title, without inventing one when there is no text. */
export function titleOf(proposal, text) {
  const first = String(text ?? '')
    .split(/\r?\n/)
    .map((line) => line.replace(/^#{1,6}\s*/, '').trim())
    .find((line) => line !== '')
  const base = first ?? ''
  const title = proposal?.scope === 'skill' && proposal?.target ? `${proposal.target}: ${base}` : base
  return title.length > 120 ? `${title.slice(0, 117)}…` : title
}

/**
 * The hash the idempotency key is built from.
 *
 * Only knowledge that would change what a reader learns is hashed: the claim (or
 * skill body), its kind, and the project it came from. Not the publish time, not
 * the wrapper, not the local job — so a retry tomorrow is the same document, and
 * a *changed* claim is visibly different before anything is overwritten.
 */
export function bodyHashOf({ kind, text, projectId }) {
  return sha256([kind, String(text ?? '').trim(), projectId].join('\n')).slice(0, 12)
}

function yamlString(value) {
  // JSON string literal is a valid YAML double-quoted scalar; it also keeps a
  // claim's colon or quote from turning into a second key.
  return JSON.stringify(String(value))
}

/**
 * The page as the team brain receives it.
 *
 * Frontmatter fields are the ones the platform's own capture path uses
 * (`title`, `type`, `project`), plus the provenance Nebis needs to attribute a
 * hit. The same identifiers are repeated in the body, because a team-side update
 * rebuilds frontmatter and the body marker is what survives that. The closing
 * line is the audit trail: proposal id, hash, project id, kind, publish date —
 * and a statement that no transcript travelled with it.
 */
export function renderBody({ proposal, item, policy, publishedAt }) {
  const date = String(publishedAt ?? nowIso()).slice(0, 10)
  const text = knowledgeText(proposal).trim()
  // The fence has to be longer than the longest backtick run in the body, or a
  // skill that documents a fenced block closes the wrapper early and the rest of
  // the page stops being what the author wrote.
  const fenceFor = (body) => {
    const longest = Math.max(0, ...(String(body).match(/`+/g) ?? []).map((run) => run.length))
    return '`'.repeat(Math.max(3, longest + 1))
  }
  const skillBody =
    proposal.scope === 'skill' ? ['## Skill body', '', `${fenceFor(text)}markdown`, text, fenceFor(text)].join('\n') : text
  const scalar = (value, fallback = 'unknown') => oneLine(String(value ?? fallback))
  const policyHash = String(
    policy?.policyHash ??
      (typeof policy?.hash === 'string' && /^[a-f0-9]{64}$/.test(policy.hash) ? policy.hash : sha256(JSON.stringify(policy ?? {}))),
  )
  const autoMerged = isAutoMergedProposal(proposal)
  const replay = item.replay ?? proposal.replay ?? {}
  const executor = replay.executor && typeof replay.executor === 'object' ? replay.executor : {}
  const replayLines =
    item.kind === 'skill'
      ? [
          `nebis_replay_run: ${scalar(replay.runId ?? proposal.replay?.runId)}`,
          `nebis_replay_executor: ${scalar(replay.executorType ?? executor.type)}`,
          `nebis_replay_image: ${scalar(replay.image ?? executor.image)}`,
          `nebis_replay_network: ${scalar(replay.network ?? executor.network)}`,
          `nebis_replay_mount: ${scalar(replay.mount ?? executor.mount)}`,
        ]
      : []
  return [
    '---',
    `title: ${yamlString(item.title)}`,
    `type: ${policy.type}`,
    `project: ${yamlString(item.project.name ?? 'global')}`,
    `nebis_proposal: ${item.proposalId}`,
    `nebis_hash: ${item.bodyHash}`,
    `nebis_kind: ${item.kind}`,
    `nebis_project: ${item.project.id}`,
    `nebis_policy_hash: ${policyHash}`,
    `nebis_auto_merged: ${autoMerged}`,
    ...replayLines,
    'source: nebis',
    '---',
    '',
    `# ${item.title}`,
    '',
    skillBody,
    '',
    '---',
    `来源：Nebis 提案 \`${item.proposalId}\` · 类型 ${item.kind} · 项目 ${item.project.id} · 正文 sha256:${item.bodyHash} · 策略 sha256:${policyHash.slice(0, 12)} · 批准于 ${date}`,
    '',
    '这条知识由成员在 Nebis 中批准后，经平台团队写入 wrapper 发布。它只包含知识正文，不包含原始会话记录。',
    '',
  ].join('\n')
}

/* --------------------------------------------------------------- the plan */

/**
 * Everything that decides whether a proposal may leave the machine.
 *
 * The reasons are returned even when one is enough to refuse: a member reading
 * `publish plan` sees the whole list rather than fixing one and meeting the next.
 */
export function isAutoMergedProposal(proposal) {
  return Array.isArray(proposal?.overrode) && proposal.overrode.includes('auto-merge')
}

function teamProblemText(problems) {
  const list = (Array.isArray(problems) ? problems : []).map((entry) =>
    oneLine(String(entry?.detail ?? entry?.kind ?? entry ?? 'invalid team manifest')),
  )
  return list.length > 0 ? list.join('; ') : 'invalid team manifest'
}

function replayExecutorOf(replay) {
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

function executorSummary(executor) {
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
}) {
  const reasons = []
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
export function localPathIn(text) {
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
export function replayEvidenceOf({ proposal, storeScope, cwd, config = {} }) {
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

export function planItem({ proposal, bucket, policy, cwd, storeScope, home = os.homedir(), config = {}, providerId = null }) {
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

export function jobFile(scope, proposalId, opts = {}) {
  // The id becomes a file name. `publish retry --all` reads ids out of job
  // files, so this is the one place a hand-edited `../..` would otherwise turn
  // into a write outside the store.
  assertProposalId(proposalId)
  return path.join(layout(scope, opts).publishJobs, `${proposalId}.json`)
}

export function readJob(scope, proposalId, opts = {}) {
  let file
  try {
    file = jobFile(scope, proposalId, opts)
  } catch {
    return null
  }
  if (!exists(file)) return null
  try {
    return readJson(file)
  } catch (err) {
    err.message = `the publish job for ${proposalId} is unreadable: ${err.message}`
    throw err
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
export function jobIntegrity(job, expectedId = null) {
  if (!job || typeof job !== 'object' || Array.isArray(job)) return { ok: false, reason: 'job-not-an-object' }
  if (typeof job.proposalId !== 'string' || (expectedId && job.proposalId !== expectedId)) {
    return { ok: false, reason: 'job-proposal-id-mismatch' }
  }
  try {
    assertProposalId(job.proposalId)
  } catch {
    return { ok: false, reason: 'job-proposal-id-invalid' }
  }
  if (typeof job.bodyHash !== 'string' || job.bodyHash === '') return { ok: false, reason: 'job-hash-missing' }
  if (!STATES.includes(job.state)) return { ok: false, reason: `job-state-unknown(${oneLine(job.state ?? 'none')})` }
  if (job.state === 'verified') {
    const remote = job.remote
    if (!remote || typeof remote !== 'object') return { ok: false, reason: 'job-verified-without-remote' }
    if (typeof remote.slug !== 'string' || remote.slug === '') return { ok: false, reason: 'job-verified-without-slug' }
    if (remote.bodyHash !== job.bodyHash) return { ok: false, reason: 'job-verified-with-another-hash' }
    if (typeof remote.verifiedAt !== 'string' || !Number.isFinite(Date.parse(remote.verifiedAt))) {
      return { ok: false, reason: 'job-verified-without-time' }
    }
  }
  return { ok: true, reason: null }
}

export function listJobs(scope, opts = {}) {
  const dir = layout(scope, opts).publishJobs
  if (!exists(dir)) return { jobs: [], unreadable: [] }
  const jobs = []
  const unreadable = []
  for (const name of fs.readdirSync(dir).filter((entry) => entry.endsWith('.json')).sort()) {
    const file = path.join(dir, name)
    try {
      const job = readJson(file)
      // A JSON document that is not a job is exactly as unusable as one that
      // does not parse, and it must not be counted as a state named "undefined".
      if (!job || typeof job !== 'object' || Array.isArray(job)) {
        unreadable.push({ file, message: 'the job file does not hold a JSON object' })
        continue
      }
      const expected = name.replace(/\.json$/, '')
      if (job.proposalId !== expected) {
        unreadable.push({ file, message: `the job names ${oneLine(job.proposalId ?? 'nothing')}, not ${expected}` })
        continue
      }
      jobs.push(job)
    } catch (err) {
      unreadable.push({ file, message: err.message })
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
export function saveJob(scope, job, opts = {}) {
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

function attemptOf(result, verify) {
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

function recordAttempt(job, attempt) {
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
export function preflight({ home = os.homedir(), env = process.env, provider } = {}) {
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
function settle({ result, verified, job, slug }) {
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
export function exitCodeFor(state) {
  if (state === 'verified') return 0
  // A withdrawal that no code path can complete is a person's pending task, the
  // same class as a conflict.
  if (state === 'needs-review' || state === 'withdrawal-pending') return 3
  return 1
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

const isPersonalScopeReason = (reason) => typeof reason === 'string' && reason.startsWith('personal-scope(')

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

/* ------------------------------------------------------------------ output */

function policyLine(policy) {
  const base = `policy: enabled=${policy.enabled} allowSkills=${policy.allowSkills} denyProjects=[${policy.denyProjects.join(', ')}] prefix=${policy.prefix} (${policy.hash})`
  return policy.teamInvalid ? `${base}\nteam-manifest-invalid(${teamProblemText(policy.teamProblems)})` : base
}

function itemLine(item, job) {
  const where = job?.remote?.slug ? `  team:${job.remote.slug}` : ''
  const risk = item.risk ? `  risk=${item.risk}` : ''
  const why = item.reasons.length > 0 ? `  ${item.reasons.join(' ')}` : ''
  return `  ${item.proposalId}  ${String(job?.state ?? item.state).padEnd(18)} ${String(item.kind).padEnd(6)} ${item.slug}  hash ${item.bodyHash}${risk}${where}${why}`
}

function jobLines(job) {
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
    ...(job.attempts?.length ? [`  attempts: ${job.attempts.length} (last rc=${job.attempts.at(-1).rc ?? 'none'}, verify=${job.attempts.at(-1).verify ?? 'none'})`] : []),
  ].join('\n')
}

/* ----------------------------------------------------------------- commands */

export function cmdProvider(flags, args, cwd) {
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
    const report = active.doctor({ probe: flags['no-probe'] !== true, env: process.env })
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

export function cmdPublish(flags, args, cwd) {
  const { scope, config, teamState } = resolveContext({ flags, cwd })
  const policy = readPolicy(config, teamState)
  const activeProvider = resolveRemoteProvider({ config, env: process.env })
  // The resolved provider is the only source of provider identity in payloads
  // and job records; with none configured it is `null` (and the actions that
  // need a remote provider refuse with NO_PROVIDER_MESSAGE before touching it).
  const providerId = activeProvider?.PROVIDER_ID ?? null
  const action = args[0] ?? 'status'

  if (action === 'status') {
    const { jobs, unreadable } = listJobs(scope, { cwd })
    const counts = {}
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
          const now = activeProvider.verify({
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
    const broken = []
    const onError = (err) => broken.push({ file: err.file, bucket: err.bucket ?? null, message: err.message })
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

    const broken = []
    const merged = listProposals(scope, 'merged', {
      cwd,
      onError: (err) => broken.push({ kind: 'proposal', file: err.file, message: err.message }),
    })
    const { jobs, unreadable: brokenJobs } = listJobs(scope, { cwd })
    const unreadable = [...broken, ...brokenJobs.map((entry) => ({ kind: 'job', file: entry.file, message: entry.message }))]
    const byId = new Map(jobs.map((job) => [job.proposalId, job]))
    // A job file nobody can read is not "no job": publishing on that basis could
    // write a second page for a proposal whose first one is already in the team.
    const unreadableIds = new Set(brokenJobs.map((entry) => path.basename(entry.file, '.json')))

    const ready = []
    const skipped = []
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

    const results = []
    for (const [index, { proposal, item }] of ready.entries()) {
      const outcome = publishItem({ scope, cwd, proposal, item, policy, provider: activeProvider, auto: true })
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
    const lines = []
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
      const counts = {}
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
    const retried = []
    const skipped = unreadable.map((entry) => ({ proposalId: null, state: 'unreadable', reason: oneLine(entry.message) }))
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
      const outcome = publishItem({ scope, cwd, proposal, item, policy, provider: activeProvider, auto: true })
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

function assertIdOrDie(id) {
  try {
    assertProposalId(id)
  } catch (err) {
    die(err.message, 2)
  }
}
