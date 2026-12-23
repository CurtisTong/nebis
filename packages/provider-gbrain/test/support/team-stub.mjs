#!/usr/bin/env node
/**
 * A stand-in for the team gbrain server, for Phase A contract runs on one machine.
 *
 * Not part of `npm test`: the checks in `test/publish.mjs` and
 * `test/malformed.mjs` use scripted wrappers and need no server. This file is
 * the manual harness for a *real* wrapper run (see
 * `docs/archive/team-knowledge-publish.md` §8):
 *
 *   node test/support/team-stub.mjs            # listens on 127.0.0.1:18777
 *   # point ~/.gbrain/team-routing.yaml's url at it, unquoted:
 *   #   url: http://127.0.0.1:18777
 *   nebis publish <id> --write
 *
 * It accepts any bearer token, keeps pages in memory, and dumps `pages.json`
 * plus `calls.log` into STUB_DIR so the wire traffic can be inspected.
 *
 * It speaks the three calls the platform wrappers make, over the same transport:
 *
 *   POST /token   form-encoded OAuth; client_credentials (read) and the cached
 *                 user token the put wrapper sends are both accepted
 *   POST /mcp     JSON-RPC 2.0 over SSE: `get_page`, `put_page`, `query`
 *
 * Every page is kept in memory and dumped to pages.json so another process can
 * inspect what the team actually holds. This is a *stand-in*, not the team
 * brain: it exists to prove the wrappers and Nebis agree on the wire shape.
 */
import fs from 'node:fs'
import http from 'node:http'

const PORT = Number(process.env.STUB_PORT ?? 18777)
const DIR = process.env.STUB_DIR ?? '/tmp/nebis-stub'
const PAGES = new Map()
let puts = 0

try {
  for (const row of JSON.parse(fs.readFileSync(`${DIR}/pages.json`, 'utf8'))) PAGES.set(row.slug, row)
} catch {
  /* first run */
}

const save = () => {
  fs.mkdirSync(DIR, { recursive: true })
  fs.writeFileSync(`${DIR}/pages.json`, JSON.stringify([...PAGES.values()], null, 2))
  fs.writeFileSync(`${DIR}/puts.txt`, String(puts))
}

function sse(res, id, result) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream' })
  res.end(`data: ${JSON.stringify({ jsonrpc: '2.0', id, result })}\n\n`)
}

function err(res, id, message) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream' })
  res.end(`data: ${JSON.stringify({ jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text: message }] } })}\n\n`)
}

const server = http.createServer((req, res) => {
  if (req.method === 'POST' && req.url === '/token') {
    let body = ''
    req.on('data', (d) => (body += d))
    req.on('end', () => {
      const grant = new URLSearchParams(body).get('grant_type') ?? 'unknown'
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ access_token: `stub-token-${grant}`, token_type: 'Bearer', expires_in: 3600, scope: 'read write' }))
    })
    return
  }
  if (req.method === 'POST' && req.url === '/mcp') {
    let body = ''
    req.on('data', (d) => (body += d))
    req.on('end', () => {
      let call
      try {
        call = JSON.parse(body)
      } catch {
        return err(res, null, 'invalid json')
      }
      const id = call.id ?? null
      const name = call?.params?.name
      const args = call?.params?.arguments ?? {}
      fs.appendFileSync(`${DIR}/calls.log`, `${new Date().toISOString()} ${name} ${JSON.stringify(args).slice(0, 120)}\n`)
      if (name === 'get_page') {
        const page = PAGES.get(args.slug)
        if (!page) return err(res, id, 'page_not_found')
        return sse(res, id, { content: [{ type: 'text', text: JSON.stringify({ slug: page.slug, content: page.content, frontmatter: page.frontmatter }) }] })
      }
      if (name === 'put_page') {
        puts += 1
        PAGES.set(args.slug, { slug: args.slug, content: args.content, frontmatter: {}, updatedAt: new Date().toISOString() })
        save()
        return sse(res, id, { content: [{ type: 'text', text: JSON.stringify({ status: 'created', slug: args.slug }) }] })
      }
      if (name === 'query') {
        const q = String(args.query ?? '')
        const tokens = q.split(/\s+/).filter((t) => t.length > 2)
        const hits = [...PAGES.values()]
          .filter((page) => tokens.length === 0 || tokens.some((token) => `${page.slug}\n${page.content}`.includes(token)))
          .slice(0, Number(args.limit ?? 10))
          .map((page) => {
            const proposal = /nebis_proposal: (\S+)/.exec(page.content)?.[1] ?? null
            return {
              slug: page.slug,
              title: /^# (.+)$/m.exec(page.content)?.[1] ?? page.slug,
              chunk_text: page.content,
              frontmatter: proposal ? { nebis_proposal: proposal } : {},
            }
          })
        return sse(res, id, { content: [{ type: 'text', text: JSON.stringify(hits) }] })
      }
      if (name === 'list_pages') return sse(res, id, { content: [{ type: 'text', text: JSON.stringify([...PAGES.keys()]) }] })
      return sse(res, id, { content: [{ type: 'text', text: JSON.stringify({ ok: true }) }] })
    })
    return
  }
  if (req.method === 'GET' && req.url === '/state') {
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ pages: [...PAGES.values()].map((page) => ({ slug: page.slug, chars: page.content.length })), puts }))
    return
  }
  res.writeHead(404)
  res.end('not found')
})

server.listen(PORT, '127.0.0.1', () => {
  fs.mkdirSync(DIR, { recursive: true })
  fs.writeFileSync(`${DIR}/ready`, String(process.pid))
  console.log(`team stub on http://127.0.0.1:${PORT} dir=${DIR}`)
})
