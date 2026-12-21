#!/usr/bin/env node
/**
 * A generic `remote-provider/v1` stub for the kernel's publish / pull tests.
 *
 * It speaks the same stdin/stdout JSON protocol any external provider does, so
 * the tests exercise the kernel's provider seam rather than one backend's
 * wrapper scripts. State lives under `NEBIS_FAKE_DIR`:
 *
 *   puts/<n>.json      every publish the kernel asked for (slug + body)
 *   team.json          the hits a `verify` search sees
 *   team-index.json    the pages a `listPages` call sees
 *
 * Failure modes are selected with environment variables, per call:
 *
 *   NEBIS_FAKE_TEAM=write|keep|0   publish writes / leaves / does not touch the team
 *   NEBIS_FAKE_RC=<n>              publish exits (reports) non-zero
 *   NEBIS_FAKE_FAIL_SLUG=<slug>    only this slug fails; NEBIS_FAKE_FAIL_RC sets its rc
 *   NEBIS_FAKE_STDERR=<text>       the failure's stderr text
 *   NEBIS_FAKE_SLEEP=<ms>          busy-wait inside publish (widens the lock window)
 *   NEBIS_FAKE_NO_TEAM=1           verify: the provider was not consulted (unchecked)
 *   NEBIS_FAKE_EMPTY_TEAM=1        verify: the search sees no hits (listing still works)
 *   NEBIS_FAKE_PAGE_TIME=<iso>     updated_at for the index row publish writes
 *   NEBIS_FAKE_PAGE_TYPE=<type>    type for that row
 *   NEBIS_FAKE_TERMINAL_REFUSAL=<code>  publish reports a terminal refusal with `reason`
 *   NEBIS_FAKE_TERMINAL_REASON=<text>   its human explanation
 *   NEBIS_FAKE_DOCTOR_OK=0         doctor reports one failing check
 *
 * No network, no credentials: everything is local files.
 */
import fs from 'node:fs'
import path from 'node:path'

const dir = process.env.NEBIS_FAKE_DIR
const env = process.env

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return fallback
  }
}

function readStdin() {
  return new Promise((resolve) => {
    let buffer = ''
    process.stdin.setEncoding('utf8')
    process.stdin.on('data', (chunk) => {
      buffer += chunk
    })
    process.stdin.on('end', () => resolve(buffer))
  })
}

function reply(value) {
  process.stdout.write(JSON.stringify(value) + '\n')
}

function markerText(hit) {
  return `${hit?.chunk_text ?? ''}\n${hit?.content ?? ''}\n${JSON.stringify(hit?.frontmatter ?? {})}`
}

/** The same ownership rule the kernel's renderer writes: frontmatter key or the closing provenance line. */
function ownsProposal(hit, proposalId) {
  if (hit?.frontmatter?.nebis_proposal === proposalId) return true
  const text = `${hit?.chunk_text ?? ''}\n${hit?.content ?? ''}`
  const escaped = String(proposalId).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return new RegExp(`(?:^|[^\\w-])(?:nebis_proposal: *|提案 *\\x60)${escaped}(?![\\w-])`, 'm').test(text)
}

function verify(payload) {
  if (env.NEBIS_FAKE_NO_TEAM === '1') {
    return {
      state: 'unchecked',
      consulted: false,
      detail: 'the provider did not consult the team (no team section was returned)',
      remote: null,
      durationMs: 0,
    }
  }
  const proposalId = String(payload.proposalId ?? '')
  const bodyHash = String(payload.bodyHash ?? '')
  const slug = String(payload.slug ?? '')
  const writtenAfter = payload.writtenAfter ? Date.parse(payload.writtenAfter) : NaN
  const hits = env.NEBIS_FAKE_EMPTY_TEAM === '1' ? [] : readJson(path.join(dir, 'team.json'), [])

  const owned = hits.filter((hit) => ownsProposal(hit, proposalId))
  if (owned.length > 0) {
    const confirmed = owned.find(
      (hit) =>
        hit?.frontmatter?.nebis_hash === bodyHash ||
        new RegExp(`sha256:${bodyHash}(?![0-9a-f])`).test(markerText(hit)),
    )
    if (confirmed) {
      return {
        state: 'verified',
        consulted: true,
        detail: null,
        durationMs: 0,
        remote: {
          slug: typeof confirmed.slug === 'string' ? confirmed.slug : null,
          title: typeof confirmed.title === 'string' ? confirmed.title : null,
          dedupedInto: Boolean(confirmed.slug && confirmed.slug !== slug),
          bodyHash,
        },
      }
    }
    return {
      state: 'conflict',
      consulted: true,
      detail: `${proposalId} is in the team brain with a different body hash`,
      durationMs: 0,
      remote: { slug: typeof owned[0]?.slug === 'string' ? owned[0].slug : null, bodyHash: null },
    }
  }

  const mentions = hits.filter((hit) => markerText(hit).includes(proposalId))
  if (mentions.length > 0) {
    return {
      state: 'conflict',
      consulted: true,
      detail: `${proposalId} is mentioned by ${typeof mentions[0]?.slug === 'string' ? mentions[0].slug : 'a team page'} without the proposal marker`,
      durationMs: 0,
      remote: { slug: typeof mentions[0]?.slug === 'string' ? mentions[0].slug : null, bodyHash: null },
    }
  }

  const taken = hits.find((hit) => hit?.slug === slug)
  if (!taken && Number.isFinite(writtenAfter)) {
    // The recent-page listing is ordered by updated_at; a page updated at or
    // after this write proves the write landed even when search cannot see it.
    const index = readJson(path.join(dir, 'team-index.json'), [])
    const page = index.find((entry) => entry?.slug === slug)
    const at = page ? Date.parse(page.updated_at ?? page.updatedAt ?? '') : NaN
    const skew = 120000
    if (page && Number.isFinite(at) && at >= writtenAfter - skew) {
      return {
        state: 'verified',
        consulted: true,
        detail: null,
        durationMs: 0,
        remote: {
          slug,
          title: typeof page.title === 'string' ? page.title : null,
          dedupedInto: false,
          bodyHash,
          verifiedAt: new Date().toISOString(),
          via: 'listing',
          updatedAt: new Date(at).toISOString(),
        },
      }
    }
  }
  if (!taken && hits.length >= 10) {
    return {
      state: 'unchecked',
      consulted: true,
      detail: 'the team search returned a full page and this page was not among the hits, which does not prove it is absent',
      remote: null,
      durationMs: 0,
    }
  }
  if (taken) {
    return {
      state: 'conflict',
      consulted: true,
      detail: `slug ${slug} already exists in the team brain without this proposal's marker`,
      durationMs: 0,
      remote: { slug, bodyHash: null },
    }
  }
  return { state: 'missing', consulted: true, detail: null, remote: null, durationMs: 0 }
}

function publish(payload) {
  const slug = String(payload.slug ?? 'unknown')
  const body = String(payload.body ?? '')
  const delay = Number(env.NEBIS_FAKE_SLEEP || '0')
  if (delay > 0) {
    const until = Date.now() + delay
    while (Date.now() < until) {
      /* widen the lock window */
    }
  }
  fs.mkdirSync(path.join(dir, 'puts'), { recursive: true })
  const n = fs.readdirSync(path.join(dir, 'puts')).length + 1
  fs.writeFileSync(
    path.join(dir, 'puts', `${n}.json`),
    JSON.stringify({ slug, argv: ['--slug', slug, '--type', payload.type], body }),
  )

  const terminalRefusal = env.NEBIS_FAKE_TERMINAL_REFUSAL || null
  let rc = Number(env.NEBIS_FAKE_RC ?? (env.NEBIS_FAKE_FAIL_SLUG ? '0' : terminalRefusal ? '1' : '0'))
  let stderr = ''
  if (env.NEBIS_FAKE_FAIL_SLUG && slug === env.NEBIS_FAKE_FAIL_SLUG) {
    rc = Number(env.NEBIS_FAKE_FAIL_RC || '1')
    stderr = env.NEBIS_FAKE_STDERR || 'fake failure for one slug'
  } else if (rc !== 0) {
    stderr = env.NEBIS_FAKE_STDERR || 'team put_page HTTP FAIL http=000'
  }
  if (rc !== 0) {
    return {
      ok: false,
      rc,
      timedOut: false,
      durationMs: 0,
      stderrTail: stderr,
      stderr,
      detail: null,
      ...(terminalRefusal
        ? { terminalRefusal, reason: env.NEBIS_FAKE_TERMINAL_REASON || 'the remote refused this revision' }
        : {}),
    }
  }

  const mode = env.NEBIS_FAKE_TEAM || 'write'
  if (mode === 'write') {
    fs.writeFileSync(path.join(dir, 'team.json'), JSON.stringify([{ slug, chunk_text: body, frontmatter: {} }]))
    const title = (/^title:\s*"?(.*?)"?\s*$/m.exec(body) || [])[1] || slug
    const stamp = env.NEBIS_FAKE_PAGE_TIME || new Date().toISOString()
    let index = readJson(path.join(dir, 'team-index.json'), [])
    if (!Array.isArray(index)) index = []
    index = index.filter((row) => row.slug !== slug)
    index.unshift({ slug, type: env.NEBIS_FAKE_PAGE_TYPE || 'convention', title, updated_at: stamp })
    fs.writeFileSync(path.join(dir, 'team-index.json'), JSON.stringify(index))
  }
  return {
    ok: true,
    rc: 0,
    timedOut: false,
    durationMs: 0,
    stderrTail: '',
    stderr: '',
    detail: null,
  }
}

function doctor(payload) {
  if (env.NEBIS_FAKE_DOCTOR_OK === '0') {
    return {
      ok: false,
      preflight: false,
      contract: 'remote-provider/v1',
      checks: [
        {
          id: 'stub-provider',
          status: 'fail',
          detail: `the stub provider was told to report itself not ready (probe=${payload.probe !== false})`,
          fix: 'unset NEBIS_FAKE_DOCTOR_OK',
        },
      ],
    }
  }
  return {
    ok: true,
    preflight: true,
    contract: 'remote-provider/v1',
    checks: [
      {
        id: 'stub-provider',
        status: 'ok',
        detail: payload.probe === false ? 'the stub provider is ready (no probe requested)' : 'the stub provider answered the probe',
        fix: null,
      },
    ],
  }
}

const raw = (await readStdin()).trim()
if (raw === '') {
  reply({ ok: false, detail: 'empty stdin payload' })
  process.exit(1)
}
let request
try {
  request = JSON.parse(raw)
} catch (err) {
  reply({ ok: false, detail: `invalid JSON: ${err.message}` })
  process.exit(1)
}
const { action, payload = {} } = request

// A small, bounded log of what the kernel asked for, so tests can assert the
// request shape (text, limit, slug) without depending on a wrapper's argv.
if (dir) {
  try {
    fs.mkdirSync(dir, { recursive: true })
    fs.appendFileSync(
      path.join(dir, 'requests.jsonl'),
      JSON.stringify({
        action,
        ...(payload.text !== undefined ? { text: payload.text } : {}),
        ...(payload.limit !== undefined ? { limit: payload.limit } : {}),
        ...(payload.slug !== undefined ? { slug: payload.slug } : {}),
        ...(payload.proposalId !== undefined ? { proposalId: payload.proposalId } : {}),
        ...(payload.probe !== undefined ? { probe: payload.probe } : {}),
      }) + '\n',
    )
  } catch {
    /* the log is a convenience, not a protocol requirement */
  }
}

if (!dir && action !== 'detect') {
  reply({ ok: false, detail: 'NEBIS_FAKE_DIR is not set' })
  process.exit(1)
}

if (action === 'detect') {
  reply({ ok: true, available: true, label: 'stub remote provider', id: 'custom' })
} else if (action === 'doctor') {
  reply(doctor(payload))
} else if (action === 'publish') {
  reply(publish(payload))
} else if (action === 'verify') {
  reply(verify(payload))
} else if (action === 'query') {
  if (env.NEBIS_FAKE_NO_TEAM === '1') {
    reply({ ok: false, teamSeen: false, failure: 'no-team-section', hits: [], detail: 'no team section was returned', durationMs: 0 })
  } else if (env.NEBIS_FAKE_GARBAGE === '1') {
    reply({ ok: false, teamSeen: true, failure: 'parse', hits: [], detail: 'the team section is not a hit list', durationMs: 0 })
  } else {
    let hits = env.NEBIS_FAKE_EMPTY_TEAM === '1' ? [] : readJson(path.join(dir, 'team.json'), [])
    if (!Array.isArray(hits)) hits = []
    const limit = Number(payload.limit ?? 10)
    reply({ ok: true, teamSeen: true, hits: hits.slice(0, limit), full: hits.length >= limit, limit, durationMs: 0 })
  }
} else if (action === 'listPages') {
  let pages = readJson(path.join(dir, 'team-index.json'), [])
  if (!Array.isArray(pages)) pages = []
  const limit = Number(payload.limit ?? 10)
  reply({ ok: true, teamSeen: true, pages: pages.slice(0, limit), limit, durationMs: 0 })
} else if (action === 'withdraw') {
  reply({
    supported: false,
    detail: 'the stub provider has no delete path; a person has to remove the page',
  })
} else {
  reply({ ok: false, detail: `unsupported action: ${action}` })
}
