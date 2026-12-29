/**
 * The gbrain adapter: the only module that talks to the hosted team brain.
 *
 * This file lives in its own package (`@nebis/provider-gbrain`) and is reached
 * from the kernel through the `remote-provider/v1` stdin/stdout protocol
 * (`src/protocol.mjs` + `bin/nebis-provider-gbrain.mjs`). Nothing in
 * `@nebis/cli` imports it any more, so the kernel keeps the promise that it
 * never opens a socket or knows one backend's wording. The contract below was
 * read off the wrapper templates the platform ships
 * (`setup-team-gbrain/templates/gbrain-put-smart.sh.template`, wrapper
 * 0.59.1.0) rather than guessed, and the parts that were *not* verified on a
 * live team brain are marked. Phase A of `docs/archive/team-knowledge-publish.md` is
 * what turns those marks into measurements.
 *
 * What the wrapper actually guarantees, and what it does not:
 *
 *   `gbrain-put-smart` reads markdown on stdin and writes both the personal
 *   brain and the team brain. Its exit code is not a per-side result: the
 *   default policy is `mandatory_dual` (rc=1 if either side failed), but a
 *   profile can set `both_optional` (rc=0 even when the team write failed and
 *   was queued). So a zero exit code can never be read as "the team has it".
 *
 *   The wrapper itself re-reads the team page with `get_page` before returning,
 *   but it prints that as prose on stderr and queues a copy on failure. Parsing
 *   that prose would couple the kernel to log wording, and the queued copy is
 *   the platform recovering on its own — not a record Nebis may claim.
 *
 *   Therefore `publish()` only reports what the process said, and `verify()`
 *   answers the only question that matters by querying the team brain through
 *   `gbrain-query-smart` and looking for this proposal's marker in the hit. A
 *   publish is `verified` when the marker is readable back, and never before.
 *
 *   Semantic dedup means the page may land under a *different* slug than the
 *   one requested (the wrapper merges a near-duplicate title into the existing
 *   page). The marker is what identifies our content; `remote.slug` is whatever
 *   the hit says. A slug that exists but does not carry the marker is a
 *   conflict, not a success.
 */

import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { createDoctor, type RoutingInfo } from './gbrain-doctor.js'
import { oneLine, resolveOnPath } from './util.js'

export interface TeamHit {
  slug?: string
  title?: string
  chunk_text?: string
  content?: string
  updated_at?: string
  updatedAt?: string
  frontmatter?: {
    nebis_proposal?: string
    nebis_hash?: string
    [key: string]: unknown
  }
  [key: string]: unknown
}

function errnoCode(err: unknown): string | undefined {
  if (err && typeof err === 'object' && 'code' in err && typeof (err as { code?: unknown }).code === 'string') {
    return (err as { code: string }).code
  }
  return undefined
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

export const PROVIDER_ID = 'gbrain'
export const PROVIDER_LABEL = 'team gbrain (gbrain-put-smart + gbrain-query-smart)'

/**
 * The wrapper version the contract below was read from. Recorded in `doctor`
 * output because the platform bumps wrapper behaviour in place: the file on
 * disk is the only version a member can be sure of.
 */
export const CONTRACT_BASELINE = 'wrapper 0.59.1.0 (read from the setup-team-gbrain templates)'

export const CAPABILITIES = {
  // `publish` is one write through the team-routing wrapper; `verify` is a
  // query through the same wrapper other members read with.
  publish: true,
  verify: true,
  // No delete path exists in the wrapper. V1 marks the local state and says so
  // rather than pretending the page is gone from team search.
  withdraw: false,
  // The wrapper's own `--dry-run` is documented but its output is prose, so the
  // adapter does not depend on it.
  dryRun: false,
}

/**
 * How far the team brain's clock may be behind this machine's.
 *
 * The page's `updated_at` is stamped server-side, and the floor it is compared
 * against is a local timestamp taken just before the write. Two machines that
 * disagree by a few seconds would otherwise turn a successful publish into
 * "the page I just wrote is older than my attempt". Two minutes is far larger
 * than NTP drift and far smaller than the gap between two different publishes of
 * the same slug.
 */
const CLOCK_SKEW_MS = 120000

const PUT_NAME = 'gbrain-put-smart'
const QUERY_NAME = 'gbrain-query-smart'

/** Where the platform installs its wrappers and state, per its own doctor. */
export function paths({ home = os.homedir() }: { home?: string } = {}) {
  return {
    put: path.join(home, '.local', 'bin', `${PUT_NAME}.sh`),
    query: path.join(home, '.local', 'bin', `${QUERY_NAME}.sh`),
    routing: path.join(home, '.gbrain', 'team-routing.yaml'),
    oauthCache: path.join(home, '.gbrain', 'oauth-token-cache.json'),
    wrapperLog: path.join(home, '.gbrain', 'wrapper.log'),
  }
}

function executable(file: string): boolean {
  try {
    fs.accessSync(file, fs.constants.X_OK)
    return true
  } catch {
    return false
  }
}

/**
 * The wrapper to run.
 *
 * `NEBIS_GBRAIN_PUT` / `NEBIS_GBRAIN_QUERY` exist for two honest reasons: a
 * member whose platform lives somewhere else than `~/.local/bin`, and the test
 * suite, which has to be able to stand in a fake wrapper. Neither is a way to
 * route around the wrapper — the value is still executed as the wrapper.
 */
export function resolveWrappers({ home = os.homedir(), env = process.env }: { home?: string; env?: NodeJS.ProcessEnv } = {}) {
  const known = paths({ home })
  const put = env.NEBIS_GBRAIN_PUT ? path.resolve(env.NEBIS_GBRAIN_PUT) : known.put
  const query = env.NEBIS_GBRAIN_QUERY ? path.resolve(env.NEBIS_GBRAIN_QUERY) : known.query
  return {
    put: executable(put) ? put : resolveOnPath(PUT_NAME, env),
    query: executable(query) ? query : resolveOnPath(QUERY_NAME, env),
    configured: { put, query },
  }
}

/**
 * The `gbrain` CLI the wrapper shells out to for the *personal* brain.
 *
 * The two `-smart` wrappers are the team seam, but each of them also calls this
 * binary for the personal half. When it is missing the put wrapper exits `1`
 * with `p_rc=1 t_rc=0` — the team side is written, the personal side is not, and
 * the exit code cannot tell a caller which. Checking for it is the only cheap
 * way for `provider doctor` to explain that shape before a publish produces it.
 */
export function resolvePersonalCli({ home = os.homedir(), env = process.env }: { home?: string; env?: NodeJS.ProcessEnv } = {}) {
  const configured = env.GBRAIN_BIN ? path.resolve(String(env.GBRAIN_BIN)) : null
  if (configured && executable(configured)) return { found: true, path: configured, source: 'GBRAIN_BIN' }
  const onPath = resolveOnPath('gbrain', env)
  if (onPath) return { found: true, path: onPath, source: 'PATH' }
  return { found: false, path: configured, source: null }
}

/**
 * The routing file, as far as the kernel needs to read it.
 *
 * It is a YAML file with a flat top-level `enabled` and `whoami`, and a
 * `team_brain:` block. A YAML parser would be a dependency for five values, and
 * the wrapper itself reads them with grep/awk — so this reads the same lines and
 * never keeps a secret. Only the *presence* of `client_secret` is reported.
 */
export function readRouting({ home = os.homedir() }: { home?: string } = {}) {
  const file = paths({ home }).routing
  let text: string
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch (err: unknown) {
    return { file, present: false, enabled: null, installState: null, whoami: null, url: null, credentials: null, error: errnoCode(err) ?? errorMessage(err) }
  }
  // Order matters: a value like `whoami: "someone"   # e.g. name@example` has its
  // closing quote before the comment, so stripping quotes first leaves them on
  // and every reader downstream compares `"someone"` with `someone`. The comment is
  // only a comment when it is preceded by whitespace, so `a#b` survives.
  const scalar = (raw: string | null): string | null =>
    raw === null ? null : raw.trim().replace(/\s+#.*$/, '').trim().replace(/^["']|["']$/g, '').trim()
  const field = (name: string): string | null => {
    const match = new RegExp(`^${name}:[ \\t]*(.+)$`, 'm').exec(text)
    return scalar(match ? match[1] : null)
  }
  const nested = (name: string): string | null => {
    const match = new RegExp(`^[ \\t]+${name}:[ \\t]*(.+)$`, 'm').exec(text)
    return scalar(match ? match[1] : null)
  }
  const url = nested('url')
  const clientId = nested('client_id')
  const clientSecret = nested('client_secret')
  const stub = [url, clientId, clientSecret].some((value) => value === null || value.startsWith('TBD_') || value === '')
  return {
    file,
    present: true,
    enabled: field('enabled') === 'true',
    installState: field('install_state'),
    whoami: field('whoami'),
    url,
    credentials: stub ? 'stub-or-missing' : 'configured',
    // Only whether the secret is there; never the value.
    secretPresent: Boolean(clientSecret && !clientSecret.startsWith('TBD_')),
  }
}

/**
 * The user-bound OAuth cache.
 *
 * The team server refuses writes from a client-credentials token with no user
 * binding (`author_unavailable`), so "a token exists" is not enough: the cache
 * has to carry a user id (or the routing file a `whoami`) and not be marked
 * `_broken` by a previous failed refresh. The token itself is never returned.
 */
export function readCredentials({ home = os.homedir(), routing = null }: { home?: string; routing?: RoutingInfo | null } = {}) {
  const file = paths({ home }).oauthCache
  let parsed: Record<string, unknown>
  try {
    const raw: unknown = JSON.parse(fs.readFileSync(file, 'utf8'))
    parsed = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {}
  } catch (err: unknown) {
    return {
      file,
      present: false,
      broken: false,
      expiresAt: null,
      expired: null,
      userBound: false,
      error: errnoCode(err) === 'ENOENT' ? 'missing' : errorMessage(err),
    }
  }
  const expiresAt = Number(parsed.expires_at)
  const nowSeconds = Date.now() / 1000
  return {
    file,
    present: true,
    broken: Boolean(parsed._broken),
    brokenHint: parsed._broken_hint ? oneLine(parsed._broken_hint) : null,
    expiresAt: Number.isFinite(expiresAt) && expiresAt > 0 ? expiresAt : null,
    expired: Number.isFinite(expiresAt) && expiresAt > 0 ? expiresAt <= nowSeconds + 30 : null,
    userBound: Boolean(parsed.user_id || parsed.userName || parsed.email || routing?.whoami),
    error: null,
  }
}

export function detect({ home = os.homedir(), env = process.env }: { home?: string; env?: NodeJS.ProcessEnv } = {}) {
  const wrappers = resolveWrappers({ home, env })
  const routing = readRouting({ home })
  const credentials = readCredentials({ home, routing })
  const available = Boolean(
    wrappers.put && wrappers.query && routing.present && routing.enabled && routing.credentials === 'configured',
  )
  return { id: PROVIDER_ID, label: PROVIDER_LABEL, available, wrappers, routing, credentials }
}

/* ------------------------------------------------------------- the query */

/**
 * The team brain's recent pages, through the wrapper's `--list` mode.
 *
 * Measured 2026-12-10 against a live team brain: `query` is semantic — even
 * asked for an exact slug it returns a full page of unrelated hits and ranks a
 * page that was written seconds ago out of the list. `--list` is not a search at
 * all: it ignores the term and returns the most recently updated pages. That
 * makes it a clue about existence and time, not proof of content.
 *
 * The entries carry `slug`, `type`, `title` and `updated_at`, and no body, so
 * this can prove *existence and time*, never content. `verify` therefore
 * reports a listing hit as `unchecked`, never `verified`.
 */
export function listPages({ home = os.homedir(), env = process.env, timeoutMs = 20000, term = 'recent', limit = 10 }: {
  home?: string
  env?: NodeJS.ProcessEnv
  timeoutMs?: number
  term?: string
  limit?: number
} = {}) {
  const wrapper = resolveWrappers({ home, env }).query
  if (!wrapper) {
    return { ok: false, teamSeen: false, pages: [], detail: 'the query wrapper is not installed', durationMs: 0, stderrTail: '' }
  }
  // The wrapper interpolates this straight into the JSON it posts, so it is an
  // integer or the default — never a caller-supplied string.
  const bounded = Number.isInteger(limit) && limit > 0 ? Math.min(limit, 100) : 10
  const started = Date.now()
  const result = spawnSync(wrapper, ['--list', term, '--limit', String(bounded)], {
    encoding: 'utf8',
    timeout: timeoutMs,
    killSignal: 'SIGKILL',
    maxBuffer: 16 * 1024 * 1024,
    env: { ...env, GBS_VERBOSE: '0' },
  })
  const durationMs = Date.now() - started
  if (result.error) {
    const timedOut = errnoCode(result.error) === 'ETIMEDOUT' || result.signal === 'SIGKILL'
    return {
      ok: false,
      teamSeen: false,
      pages: [],
      durationMs,
      detail: timedOut ? `team listing timed out after ${Math.round(timeoutMs / 1000)}s` : String(result.error.message ?? result.error),
      stderrTail: tail(result.stderr),
    }
  }
  const sections = parseQuerySections(result.stdout)
  const team = sections.find((section) => section.source === 'team')
  if (!team) {
    return {
      ok: false,
      teamSeen: false,
      pages: [],
      durationMs,
      detail: 'the wrapper printed no [team] section for --list (team routing off, or the team listing failed)',
      stderrTail: tail(result.stderr),
    }
  }
  const parsed = parseTeamHits(team.text)
  return {
    ok: parsed.error === null,
    teamSeen: true,
    pages: parsed.hits,
    limit: bounded,
    durationMs,
    detail: parsed.error,
    stderrTail: tail(result.stderr),
  }
}

/**
 * Split `gbrain-query-smart` output into its two labelled sections.
 *
 * The wrapper prints `----- [personal] ... -----` and `----- [team] ... -----`
 * headers and puts the team MCP payload (a JSON array, as the wrapper's own
 * dedup code parses it) under the second. When the team query fails the wrapper
 * still exits 0 and simply omits the section, which is exactly why the section's
 * presence — not the exit code — is what this adapter treats as "the team was
 * asked".
 */
export function parseQuerySections(stdout: unknown) {
  const sections: Array<{ source: string; lines: string[] }> = []
  let current: { source: string; lines: string[] } | null = null
  for (const line of String(stdout ?? '').split(/\r?\n/)) {
    const header = /^----- \[(personal|team)\][^-]*-----\s*$/.exec(line)
    if (header) {
      current = { source: header[1], lines: [] }
      sections.push(current)
      continue
    }
    if (current) current.lines.push(line)
  }
  return sections.map((section) => ({ source: section.source, text: section.lines.join('\n').trim() }))
}

/** The hit array from the team section, or a reason it could not be read. */
export function parseTeamHits(text: unknown) {
  const body = String(text ?? '').trim()
  if (body === '') return { hits: [], error: null }
  const candidates = [body]
  const arrayStart = body.indexOf('[')
  const arrayEnd = body.lastIndexOf(']')
  if (arrayStart >= 0 && arrayEnd > arrayStart) candidates.push(body.slice(arrayStart, arrayEnd + 1))
  const objectStart = body.indexOf('{')
  const objectEnd = body.lastIndexOf('}')
  if (objectStart >= 0 && objectEnd > objectStart) candidates.push(body.slice(objectStart, objectEnd + 1))
  let parsed: unknown = null
  for (const candidate of candidates) {
    try {
      parsed = JSON.parse(candidate)
      break
    } catch {
      /* try the next slice */
    }
  }
  if (parsed === null) return { hits: [] as TeamHit[], error: 'the team section is not JSON' }
  const obj = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null
  const list: unknown[] | null = Array.isArray(parsed)
    ? parsed
    : Array.isArray(obj?.results)
      ? obj.results
      : Array.isArray(obj?.hits)
        ? obj.hits
        : Array.isArray(obj?.data)
          ? obj.data
          : obj && typeof obj.slug === 'string'
            ? [obj]
            : null
  if (!list) return { hits: [] as TeamHit[], error: 'the team section has no hit list' }
  return {
    hits: list.filter((hit): hit is TeamHit => Boolean(hit && typeof hit === 'object')),
    error: null,
  }
}

function tail(text: unknown, limit = 400): string {
  const value = String(text ?? '')
  return value.length > limit ? value.slice(-limit) : value
}

/**
 * Run one team query through the wrapper other members use.
 *
 * The timeout is deliberately short: this is a read used for verification, and
 * a member waiting on `publish status` should not inherit the wrapper's full
 * retry budget. A timeout is `unreachable`, never "not published".
 */
export function query({ text = '', home = os.homedir(), env = process.env, timeoutMs = 20000, limit = 10 }: {
  text?: string
  home?: string
  env?: NodeJS.ProcessEnv
  timeoutMs?: number
  limit?: number
} = {}) {
  const wrapper = resolveWrappers({ home, env }).query
  if (!wrapper) return { ok: false, teamSeen: false, failure: 'missing-wrapper', hits: [], detail: 'the query wrapper is not installed', stderrTail: '' }
  const started = Date.now()
  const result = spawnSync(wrapper, ['--limit', String(limit), text], {
    encoding: 'utf8',
    timeout: timeoutMs,
    killSignal: 'SIGKILL',
    maxBuffer: 16 * 1024 * 1024,
    env: { ...env, GBS_VERBOSE: '0' },
  })
  const durationMs = Date.now() - started
  if (result.error) {
    const timedOut = errnoCode(result.error) === 'ETIMEDOUT' || result.signal === 'SIGKILL'
    return {
      ok: false,
      teamSeen: false,
      failure: timedOut ? 'timeout' : 'error',
      hits: [] as TeamHit[],
      durationMs,
      detail: timedOut ? `team query timed out after ${Math.round(timeoutMs / 1000)}s` : String(result.error.message ?? result.error),
      stderrTail: tail(result.stderr),
    }
  }
  const sections = parseQuerySections(result.stdout)
  const team = sections.find((section) => section.source === 'team')
  if (!team) {
    // A personal-only reload (toggle off) and a failed team call look the same
    // from here. Say so instead of guessing which one it was.
    return {
      ok: false,
      teamSeen: false,
      failure: 'no-team-section',
      hits: [],
      durationMs,
      detail: 'the wrapper printed no [team] section (team routing off, or the team query failed)',
      stderrTail: tail(result.stderr),
    }
  }
  const parsed = parseTeamHits(team.text)
  return {
    ok: parsed.error === null,
    teamSeen: true,
    failure: parsed.error === null ? null : 'parse',
    hits: parsed.hits,
    // A full result page means "there may be more": absence in it is weaker than
    // absence in a short one, and the team query ranks by relevance rather than
    // filtering. Measured on the live team brain (2026-12-10): a page was found
    // at rank 9 of 10 for its own proposal id, so a top-N miss proves nothing.
    full: parsed.hits.length >= limit,
    limit,
    durationMs,
    detail: parsed.error,
    stderrTail: tail(result.stderr),
  }
}

const markerText = (hit: TeamHit) =>
  `${hit?.chunk_text ?? ''}\n${hit?.content ?? ''}\n${JSON.stringify(hit?.frontmatter ?? {})}`

/**
 * Does this hit belong to that proposal?
 *
 * A page's prose can mention another proposal (`supersedes p-…`), so a bare
 * substring is not ownership. The markers are the ones `renderBody` writes: the
 * frontmatter key, the `nebis_proposal:` line, and the provenance backtick in
 * the closing line.
 */
const ownsProposal = (hit: TeamHit, proposalId: string) => {
  if (hit?.frontmatter?.nebis_proposal === proposalId) return true
  const text = `${hit?.chunk_text ?? ''}\n${hit?.content ?? ''}`
  const escaped = proposalId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return new RegExp(`(?:^|[^\\w-])(?:nebis_proposal: *|提案 *\\x60)${escaped}(?![\\w-])`, 'm').test(text)
}

/**
 * Is this proposal readable back from the team brain?
 *
 * Answers one of four things, and only one of them is success:
 *
 *   verified   a hit carries this proposal id and this body hash
 *   conflict   a hit carries the id with a *different* hash, or the requested
 *              slug is taken by content that is not ours
 *   missing    the team answered and does not have it
 *   unchecked  the wrapper did not route the query to the team (routing off, or
 *              the team call failed) — neither presence nor absence
 *   unreachable the team was asked and the answer could not be read
 */
export function verify({ proposalId = '', bodyHash = '', slug = '', home = os.homedir(), env = process.env, timeoutMs = 20000, writtenAfter = null }: {
  proposalId?: string
  bodyHash?: string
  slug?: string
  home?: string
  env?: NodeJS.ProcessEnv
  timeoutMs?: number
  writtenAfter?: string | null
} = {}) {
  const first = query({ text: proposalId, home, env, timeoutMs })
  // "No [team] section" means the wrapper did not route this to the team at all
  // (toggle off, or the team call failed and only the personal half ran). That is
  // neither presence nor absence: an absence claim would be made without asking
  // the team, and a success claim without hearing from it.
  if (!first.teamSeen && first.failure === 'no-team-section') {
    return { state: 'unchecked', consulted: false, detail: first.detail, remote: null, durationMs: first.durationMs }
  }
  if (!first.teamSeen) {
    return { state: 'unreachable', consulted: false, detail: first.detail, remote: null, durationMs: first.durationMs }
  }
  if (first.teamSeen && !first.ok) {
    return { state: 'unreachable', consulted: true, detail: first.detail, remote: null, durationMs: first.durationMs }
  }

  const owns = first.hits.filter((hit) => ownsProposal(hit, proposalId))
  if (owns.length > 0) {
    const confirmed = owns.find(
      (hit) =>
        hit?.frontmatter?.nebis_hash === bodyHash ||
        new RegExp(`sha256:${bodyHash}(?![0-9a-f])`).test(markerText(hit)),
    )
    if (confirmed) {
      return {
        state: 'verified',
        consulted: true,
        detail: null,
        durationMs: first.durationMs,
        remote: {
          slug: typeof confirmed.slug === 'string' ? confirmed.slug : null,
          title: typeof confirmed.title === 'string' ? confirmed.title : null,
          // Semantic dedup can move a page under an existing slug; saying so is
          // a fact about the team brain, not a failure.
          dedupedInto: Boolean(confirmed.slug && confirmed.slug !== slug),
          bodyHash,
        },
      }
    }
    return {
      state: 'conflict',
      consulted: true,
      detail: `${proposalId} is in the team brain with a different body hash`,
      durationMs: first.durationMs,
      remote: { slug: typeof owns[0]?.slug === 'string' ? owns[0].slug : null, bodyHash: null },
    }
  }

  // A hit that names the proposal without carrying its markers is the state a
  // semantic dedup leaves behind if the merge lost the provenance line: from
  // here it is indistinguishable from somebody else writing about us, and both
  // deserve a person rather than a second page.
  const mentions = first.hits.filter((hit) => markerText(hit).includes(proposalId))
  if (mentions.length > 0) {
    return {
      state: 'conflict',
      consulted: true,
      detail: `${proposalId} is mentioned by ${typeof mentions[0]?.slug === 'string' ? mentions[0].slug : 'a team page'} without the proposal marker`,
      durationMs: first.durationMs,
      remote: { slug: typeof mentions[0]?.slug === 'string' ? mentions[0].slug : null, bodyHash: null },
    }
  }

  // The marker search can miss when the query engine ranks another chunk of the
  // same page first, so ask once by slug before calling it missing.
  const second = query({ text: slug, home, env, timeoutMs })
  if (!second.teamSeen && second.failure === 'no-team-section') {
    return { state: 'unchecked', consulted: false, detail: second.detail, remote: null, durationMs: second.durationMs }
  }
  if (!second.teamSeen || (second.teamSeen && !second.ok)) {
    return { state: 'unreachable', consulted: Boolean(second.teamSeen), detail: second.detail, remote: null, durationMs: second.durationMs }
  }
  // The one question the semantic engine cannot answer is the one that matters
  // right after a write: is the page that was just posted there? Ask the listing,
  // which is ordered by `updated_at` and therefore shows it first. Only consulted
  // when the caller says a write just happened — without that anchor a page seen
  // in the recent list proves nothing about this attempt.
  const taken = second.hits.find((hit) => hit?.slug === slug)
  if (!taken && writtenAfter) {
    const floor = Date.parse(writtenAfter)
    const listing = listPages({ home, env, timeoutMs })
    const page = listing.ok ? listing.pages.find((entry) => entry?.slug === slug) : null
    const at = page ? Date.parse(page.updated_at ?? page.updatedAt ?? '') : NaN
    // Clock skew between this machine and the team brain is real (the wrapper
    // stamps the page server-side), and a page written *before* this attempt is
    // the thing this guard exists to exclude, so the window is generous on the
    // near side and hard on the far side.
    // Absence from the listing is evidence only when the listing *reaches back
    // past* the write: it holds the N most recently updated pages, so if its
    // oldest entry predates this write and our slug is not in it, the page was
    // removed. If everything in the listing is newer than the write, the page
    // may simply have aged out of the window, and nothing is proven.
    if (!page && listing.ok && Array.isArray(listing.pages) && listing.pages.length > 0) {
      const stamps = listing.pages
        .map((entry) => Date.parse(entry?.updated_at ?? entry?.updatedAt ?? ''))
        .filter((value) => Number.isFinite(value))
      const oldest = stamps.length > 0 ? Math.min(...stamps) : NaN
      if (Number.isFinite(oldest) && Number.isFinite(floor) && oldest <= floor - CLOCK_SKEW_MS) {
        return {
          state: 'missing',
          consulted: true,
          detail: `the page is not among the team's ${listing.pages.length} most recently updated pages, and that window reaches back to before this write, so it was removed`,
          remote: null,
          durationMs: listing.durationMs,
        }
      }
    }
    if (page && Number.isFinite(floor) && Number.isFinite(at) && at >= floor - CLOCK_SKEW_MS) {
      // The listing has no body: it proves a page with this slug was updated
      // around this attempt, not that it carries this proposal's marker and
      // body hash. Somebody else editing the same slug, or a stale page
      // re-stamped by another write, would otherwise be reported as our write
      // having landed. Return what the read actually proves; the CLI treats
      // `unchecked` as a miss to review, never as success.
      return {
        state: 'unchecked',
        consulted: true,
        detail: `the team listing shows ${slug} updated at ${new Date(at).toISOString()}, but the listing carries no body; the proposal marker and hash were not read back`,
        durationMs: listing.durationMs,
        remote: null,
      }
    }
  }
  if (!taken && (first.full || second.full)) {
    // The query engine returned a full page both times and ranked our page out.
    // That is not "the team does not have it" — it is "the search did not show
    // it", and writing again on that evidence is how a duplicate gets made.
    return {
      state: 'unchecked',
      consulted: true,
      detail: 'the team search returned a full page and this page was not among the hits, which does not prove it is absent',
      remote: null,
      durationMs: second.durationMs,
    }
  }
  if (taken) {
    return {
      state: 'conflict',
      consulted: true,
      detail: `slug ${slug} already exists in the team brain without this proposal's marker`,
      durationMs: second.durationMs,
      remote: { slug, bodyHash: null },
    }
  }
  return { state: 'missing', consulted: true, detail: null, remote: null, durationMs: second.durationMs }
}

/* --------------------------------------------------------------- the write */

/**
 * Refusals the wrapper prints that will not change by being retried.
 *
 * Each entry is a string the wrapper prints and the reason it is terminal. The
 * list is deliberately short and measured: a refusal that *might* clear on its
 * own belongs in a retryable failure, and putting one here would hide a real
 * transient from `retry`. The kernel never sees these strings: `publish`
 * returns `terminalRefusal` + `reason`, and the kernel parks the job on those
 * fields instead of hardcoding one provider's wording.
 */
const TERMINAL_REFUSALS = [
  {
    needle: 'revision_required',
    why: 'the personal brain already holds this page and `capture` cannot overwrite it without an expected revision; delete that page (`gbrain delete <slug>`) or publish under a new slug',
  },
]

/**
 * Hand one markdown body to the wrapper.
 *
 * The result is a process result, not a publish result: `rc` is the wrapper's
 * combined exit code. `GBS_POLICY` is pinned to `mandatory_dual` so a team-side
 * failure cannot hide behind a `both_optional` profile setting; the caller still
 * verifies, because even `mandatory_dual` cannot say *which* side failed.
 */
export function publish({ body = '', slug = '', type = 'convention', home = os.homedir(), env = process.env, timeoutMs = 180000 }: {
  body?: string
  slug?: string
  type?: string
  home?: string
  env?: NodeJS.ProcessEnv
  timeoutMs?: number
} = {}) {
  const wrapper = resolveWrappers({ home, env }).put
  if (!wrapper) {
    return { ok: false, rc: null, timedOut: false, durationMs: 0, stderrTail: '', detail: 'the put wrapper is not installed' }
  }
  const started = Date.now()
  const result = spawnSync(wrapper, ['--slug', slug, '--type', type], {
    input: body,
    encoding: 'utf8',
    timeout: timeoutMs,
    killSignal: 'SIGKILL',
    maxBuffer: 16 * 1024 * 1024,
    env: { ...env, GBS_POLICY: env.GBS_POLICY ?? 'mandatory_dual' },
  })
  const durationMs = Date.now() - started
  const timedOut = errnoCode(result.error) === 'ETIMEDOUT' || result.signal === 'SIGKILL'
  const rc = typeof result.status === 'number' ? result.status : null
  const stderr = String(result.stderr ?? '')
  const refusal = typeof rc === 'number' && rc !== 0 ? TERMINAL_REFUSALS.find((entry) => stderr.includes(entry.needle)) : null
  return {
    ok: rc === 0 && !result.error,
    rc,
    timedOut,
    durationMs,
    signal: result.signal ?? null,
    // A refusal that repeats on every attempt is declared to the kernel so it
    // can park the job for a person without knowing this provider's words.
    ...(refusal ? { terminalRefusal: refusal.needle, reason: refusal.why } : {}),
    // The short tail is what a job record carries; the wider `stderr` is what
    // classification reads. A live refusal (`revision_required`) printed its
    // reason before a deprecation warning and a queue line, so a 400-character
    // tail from the end never contained it and the refusal was misfiled as a
    // transient.
    stderrTail: tail(stderr),
    stderr: stderr.slice(-8000),
    detail: result.error ? String(result.error.message ?? result.error) : null,
  }
}

/**
 * There is no delete path in the wrapper, and V1 does not invent one.
 *
 * Measured on the live team brain (2026-12-10): the server does expose
 * `delete_page` over MCP — a soft delete, hidden from `get_page` and `query`,
 * restorable for 72h with `restore_page`, and visible with
 * `get_page(include_deleted: true)` afterwards. That is a working contract, but
 * it is not reachable through `gbrain-put-smart`, and calling the MCP endpoint
 * from here would put a socket and a second credential path inside a kernel that
 * promises neither. So the honest state stays "a person has to do it", and the
 * shape of what they do is now known.
 */
export function withdraw() {
  return {
    supported: false,
    detail:
      'the platform wrapper has no delete path; its MCP tool delete_page does (72h soft delete, restorable), so a team admin or a wrapper command has to remove the page',
    remoteCapability: {
      tool: 'delete_page',
      kind: 'soft',
      restorableForHours: 72,
      restoreTool: 'restore_page',
      reachableFromWrapper: false,
    },
  }
}

/* --------------------------------------------------------------- the doctor */

export const doctor = createDoctor({
  PROVIDER_ID,
  CONTRACT_BASELINE,
  PUT_NAME,
  QUERY_NAME,
  resolveWrappers,
  resolvePersonalCli,
  readRouting,
  readCredentials,
  query,
})
