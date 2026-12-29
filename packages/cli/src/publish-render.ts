/**
 * Team page Markdown/frontmatter rendering for publish.
 */
import { nowIso, oneLine, sha256 } from './util.js'

/** A proposal as the publish renderer reads it. Open JSON, narrowed on use. */
export interface KnowledgeProposal {
  id: string
  scope?: string
  kind?: string
  status?: string
  title?: string
  claim?: string
  body?: string
  target?: string
  evidence?: unknown[]
  patch?: { before?: string; after?: string }
  beforeHash?: string | null
  afterHash?: string | null
  replay?: unknown
  verification?: unknown
  knowledgeState?: unknown
  overrode?: unknown
  appliedAt?: unknown
  project?: unknown
  risk?: unknown
  [key: string]: unknown
}

/** Replay metadata recorded on a proposal or publish item. */
export interface ReplayExecutorInfo {
  type?: unknown
  image?: unknown
  network?: unknown
  mount?: unknown
  [key: string]: unknown
}

export interface ReplayRenderInfo {
  runId?: unknown
  executorType?: unknown
  image?: unknown
  network?: unknown
  mount?: unknown
  executor?: unknown
  [key: string]: unknown
}

/** The publish item `renderBody` reads. */
export interface RenderItem {
  proposalId: string
  kind?: string
  slug?: string
  title: string
  bodyHash: string
  project: { name?: string | null; id: string }
  replay?: unknown
  [key: string]: unknown
}

/** The policy fields that end up in the rendered page. */
export interface RenderPolicy {
  type?: string
  hash?: string | null
  policyHash?: string | null
  [key: string]: unknown
}

export interface RenderBodyInput {
  proposal: KnowledgeProposal
  item: RenderItem
  policy: RenderPolicy
  publishedAt?: unknown
}

export interface BodyHashInput {
  kind?: unknown
  text?: unknown
  projectId?: unknown
}

/* ------------------------------------------------------------ the knowledge */

/** The text that becomes the page body: a claim, or the skill's candidate body. */
export function knowledgeText(proposal: KnowledgeProposal | null | undefined): string {
  if (!proposal || typeof proposal !== 'object') return ''
  if (proposal.scope === 'skill') return String(proposal.patch?.after ?? '')
  return String(proposal.claim ?? '')
}

/** One line that can be a title, without inventing one when there is no text. */
export function titleOf(proposal: KnowledgeProposal | null | undefined, text: unknown): string {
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
export function bodyHashOf({ kind, text, projectId }: BodyHashInput): string {
  return sha256([kind, String(text ?? '').trim(), projectId].join('\n')).slice(0, 12)
}

function yamlString(value: unknown): string {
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
export function renderBody({ proposal, item, policy, publishedAt }: RenderBodyInput): string {
  const date = String(publishedAt ?? nowIso()).slice(0, 10)
  const text = knowledgeText(proposal).trim()
  // The fence has to be longer than the longest backtick run in the body, or a
  // skill that documents a fenced block closes the wrapper early and the rest of
  // the page stops being what the author wrote.
  const fenceFor = (body: unknown) => {
    const longest = Math.max(0, ...(String(body).match(/`+/g) ?? []).map((run) => run.length))
    return '`'.repeat(Math.max(3, longest + 1))
  }
  const skillBody =
    proposal.scope === 'skill' ? ['## Skill body', '', `${fenceFor(text)}markdown`, text, fenceFor(text)].join('\n') : text
  const scalar = (value: unknown, fallback: unknown = 'unknown') => oneLine(String(value ?? fallback))
  const policyHash = String(
    policy?.policyHash ??
      (typeof policy?.hash === 'string' && /^[a-f0-9]{64}$/.test(policy.hash) ? policy.hash : sha256(JSON.stringify(policy ?? {}))),
  )
  const autoMerged = isAutoMergedProposal(proposal)
  const replay = (item.replay ?? proposal.replay ?? {}) as ReplayRenderInfo
  const executor: ReplayExecutorInfo =
    replay.executor && typeof replay.executor === 'object' ? (replay.executor as ReplayExecutorInfo) : {}
  const replayLines =
    item.kind === 'skill'
      ? [
          `nebis_replay_run: ${scalar(replay.runId ?? (proposal.replay as ReplayRenderInfo | null | undefined)?.runId)}`,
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
export function isAutoMergedProposal(proposal: KnowledgeProposal | null | undefined): boolean {
  return Array.isArray(proposal?.overrode) && proposal.overrode.includes('auto-merge')
}
