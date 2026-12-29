/**
 * `nebis pull`: read what the remote team brain has, as far as the configured
 * provider can be read.
 *
 * Publishing is one-way on purpose: the kernel sends an approved page out and
 * verifies it landed. This module is the other direction, and it is deliberately
 * small, because a `remote-provider/v1` provider's read surface is small. It
 * asks the configured provider (`NEBIS_REMOTE_PROVIDER` / `REMOTE_PROVIDER`)
 * through two actions:
 *
 *   - `query` answers with *excerpts*: one passage of a page, ranked by the
 *     provider, with no frontmatter and no promise that the other chunks of
 *     that page are in the result. A hit is printed as the excerpt it is, with
 *     the chunk index and the score where the provider supplies them.
 *   - `listPages` answers with the most recently updated pages and no body at
 *     all; the listing is ordered by time and is not a search.
 *
 * So there is no faithful way to bring a *whole page* back, and nothing here
 * pretends otherwise. `pull` writes nothing — not memory, not a skill, not
 * a proposal. A proposal needs local session evidence (`assertProposalShape`),
 * and a team page has none; inventing a session id would be caught by
 * `evidence-not-observed` anyway, which is the gate working.
 *
 * What `pull` does add over calling the provider by hand: the four states of
 * "was the remote actually asked" kept apart, a stable JSON shape, and the one
 * thing the local machine knows that the team brain does not — whether a hit
 * is a page this store published, and what the local publish job recorded.
 */

import os from 'node:os'

import { NO_PROVIDER_MESSAGE, resolveRemoteProvider } from './remote-provider.js'
import { die, out, resolveContext, warn } from './cli-core.js'
import { listJobs, readPolicy } from './publish.js'
import { oneLine } from './text.js'

export const LIMITS = { min: 1, max: 50, default: 10 }

/** How much of one excerpt the terminal view prints; `--json` keeps the whole chunk. */
const EXCERPT_CHARS = 320

const PROPOSAL_MARKER = /(?:nebis_proposal:[ \t]*|来源：Nebis 提案[ \t]*`?)(p-\d{8}-\d{3})(?!\d)/

/** `--limit` as an integer inside the range, or null when it is anything else. */
export function parseLimit(value: any) {
  if (value === undefined) return LIMITS.default
  if (!/^\d+$/.test(String(value))) return null
  const parsed = Number(value)
  return Number.isInteger(parsed) && parsed >= LIMITS.min && parsed <= LIMITS.max ? parsed : null
}

/**
 * What the local store knows about one remote page.
 *
 * `origin` is a fact about the page's own bytes — the slug prefix this store
 * publishes under, or the provenance line `renderBody` writes — and only when
 * it is actually there. `local` is a fact about this machine: a publish job
 * for that proposal. Neither is an inference from the title or the topic.
 */
export function annotate(entry: any, { prefix, jobs }: any) {
  const slug = typeof entry.slug === 'string' ? entry.slug : ''
  const text = typeof entry.text === 'string' ? entry.text : ''
  const marked = PROPOSAL_MARKER.exec(text)
  const proposalId = marked ? marked[1] : null
  const origin = slug.startsWith(`${prefix}/`) || proposalId !== null ? 'nebis' : null
  const job = jobs.find(
    (candidate: any) =>
      (proposalId !== null && candidate.proposalId === proposalId) ||
      (slug !== '' && (candidate.remote?.slug === slug || candidate.slug === slug)),
  )
  return {
    origin,
    proposalId: proposalId ?? (job ? job.proposalId : null),
    local: job
      ? {
          proposalId: job.proposalId,
          state: job.state ?? null,
          slug: job.remote?.slug ?? job.slug ?? null,
          verifiedAt: job.remote?.verifiedAt ?? null,
        }
      : null,
  }
}

/** One team hit, in the shape `pull` prints. Unknown fields are not guessed. */
function hitOf(hit: any) {
  return {
    slug: typeof hit.slug === 'string' ? hit.slug : null,
    title: typeof hit.title === 'string' ? hit.title : null,
    type: typeof hit.type === 'string' ? hit.type : null,
    chunkIndex: Number.isInteger(hit.chunk_index) ? hit.chunk_index
      : Number.isInteger(hit.chunk) ? hit.chunk : null,
    chunkId: hit.chunk_id ?? null,
    score: typeof hit.score === 'number' ? hit.score : null,
    text: typeof hit.chunk_text === 'string' ? hit.chunk_text
      : typeof hit.content === 'string' ? hit.content
        : typeof hit.text === 'string' ? hit.text : '',
  }
}

/** One listed page. The listing carries no body, so there is no text to carry. */
function pageOf(page: any) {
  return {
    slug: typeof page.slug === 'string' ? page.slug : null,
    title: typeof page.title === 'string' ? page.title : null,
    type: typeof page.type === 'string' ? page.type : null,
    updatedAt: typeof page.updated_at === 'string' ? page.updated_at : typeof page.updatedAt === 'string' ? page.updatedAt : null,
  }
}

/**
 * The four answers to "did the team brain answer", kept apart.
 *
 *   answered        the team answered; hits may be zero
 *   not-consulted   the wrapper never routed the question to the team (toggle
 *                   off, or the team call failed): neither presence nor absence
 *   unreachable     the team was asked and the answer could not be read, or the
 *                   wrapper is not installed
 *   unreadable      a team section came back and is not a hit list
 */
function stateOf(result: any) {
  if (result.failure === 'missing-wrapper') return 'unreachable'
  if (!result.teamSeen) return result.failure === 'no-team-section' || result.detail?.includes('no [team] section') ? 'not-consulted' : 'unreachable'
  return result.ok ? 'answered' : 'unreadable'
}

function localLine(local: any) {
  if (!local) return ''
  const verified = local.state === 'verified' ? `, verified ${local.verifiedAt ?? 'at an unrecorded time'}` : ''
  return `  · published here as ${local.proposalId} (${local.state ?? 'unknown state'}${verified})`
}

function hitLines(hit: any, index: any) {
  const where = [
    hit.type ? `[${oneLine(hit.type, 40)}]` : null,
    hit.chunkIndex === null ? null : `chunk #${hit.chunkIndex}`,
    hit.score === null ? null : `score ${hit.score.toFixed(2)}`,
    hit.origin === 'nebis' ? 'nebis page' : null,
  ].filter(Boolean)
  const text = oneLine(hit.text, EXCERPT_CHARS)
  return [
    `  ${index + 1}. ${oneLine(hit.slug ?? '(no slug)', 120)}  ${where.join('  ')}${localLine(hit.local)}`,
    ...(text === '' ? [] : [`     ${text}${hit.text.length > EXCERPT_CHARS ? '…' : ''}`]),
  ]
}

function pageLines(page: any, index: any) {
  return [
    `  ${index + 1}. ${oneLine(page.slug ?? '(no slug)', 120)}  ${[
      page.type ? `[${oneLine(page.type, 40)}]` : null,
      page.updatedAt ? oneLine(page.updatedAt, 40) : null,
      page.origin === 'nebis' ? 'nebis page' : null,
    ].filter(Boolean).join('  ')}${localLine(page.local)}`,
    ...(page.title ? [`     ${oneLine(page.title, 160)}`] : []),
  ]
}

export function cmdPull(flags: any, args: any, cwd: any) {
  const text = args.join(' ').trim()
  if (flags.list && text !== '') die('--list takes no words: the listing is ordered by time and ignores them', 2)
  const mode = flags.list || text === '' ? 'list' : 'query'
  const limit = parseLimit(flags.limit)
  if (limit === null) die(`--limit must be an integer from ${LIMITS.min} to ${LIMITS.max}`, 2)

  const { scope, config } = resolveContext({ flags, cwd })
  const provider = resolveRemoteProvider({ config, env: process.env })
  // `pull` needs a remote provider; with none configured, say how to set one
  // instead of crashing.
  if (!provider) die(NO_PROVIDER_MESSAGE, 2)
  const prefix = readPolicy(config).prefix
  const { jobs, unreadable } = listJobs(scope, { cwd })
  const options = { home: os.homedir(), env: process.env, limit }

  const result =
    mode === 'query'
      ? provider.query({ ...options, text })
      : provider.listPages({ ...options, term: 'recent' })
  const state = stateOf(result)
  const context = { prefix, jobs }

  const hits = mode === 'query' && Array.isArray(result.hits) ? result.hits.map(hitOf).map((hit: any) => ({ ...hit, ...annotate(hit, context) })) : []
  const pages = mode === 'list' && Array.isArray(result.pages) ? result.pages.map(pageOf).map((page: any) => ({ ...page, ...annotate(page, context) })) : []
  const answered = state === 'answered'

  const note =
    mode === 'query'
      ? `excerpts are the chunks the team brain ranked for this query, not whole pages; a page that is not among ${limit} hits is not proven absent (full text: --json)`
      : 'the listing carries no body; `nebis pull <words>` searches for excerpts'
  const document = {
    provider: provider.PROVIDER_ID,
    mode,
    ...(mode === 'query' ? { text } : {}),
    limit,
    state,
    teamSeen: Boolean(result.teamSeen),
    ok: answered,
    detail: result.detail ?? null,
    durationMs: result.durationMs ?? null,
    // A full page of hits means "there may be more": absence in it is weaker
    // than absence in a short one, and the search ranks rather than filters.
    ...(mode === 'query' ? { full: Boolean(result.full) } : {}),
    hits,
    pages,
    // A job file that could not be read is a hit that may be missing its
    // "published here" mark, so it is named rather than left out silently.
    unreadableJobs: unreadable.map((entry: any) => ({ file: entry.file, message: oneLine(entry.message, 200) })),
    note,
  }

  const head =
    mode === 'query'
      ? `team brain · ${provider.PROVIDER_ID} · query ${JSON.stringify(oneLine(text, 120))} · ${hits.length} hit(s) · ${Math.round((result.durationMs ?? 0) / 100) / 10}s`
      : `team brain · ${provider.PROVIDER_ID} · ${pages.length} most recently updated page(s) · ${Math.round((result.durationMs ?? 0) / 100) / 10}s`
  const body = mode === 'query' ? hits.flatMap(hitLines) : pages.flatMap(pageLines)
  const lines = answered
    ? [head, ...body, '', note]
    : [head, `  ${state}: ${oneLine(result.detail ?? 'the team brain did not answer', 300)}`]
  if (unreadable.length > 0) {
    lines.push('', `WARNING — ${unreadable.length} publish job file(s) could not be read; "published here" may be incomplete`)
  }

  out(document, flags.json, lines.join('\n'))
  if (!answered) {
    warn(`pull: ${state}: ${result.detail ?? 'the team brain did not answer'}`)
    process.exitCode = 1
  }
}
