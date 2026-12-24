#!/usr/bin/env node
/**
 * Official reference external remote provider for nebis (directory / Git folder).
 *
 * Writes published pages as Markdown files + an `index.json` inside the folder
 * pointed to by `NEBIS_REMOTE_DIR`. Ideal for syncing team knowledge via a
 * shared Git repo, NAS folder, or testing `NEBIS_REMOTE_PROVIDER` offline.
 *
 * Usage:
 *   export NEBIS_REMOTE_PROVIDER="/path/to/remote-provider-dir.mjs"
 *   export NEBIS_REMOTE_DIR="/path/to/team-wiki-repo/nebis"
 *   nebis remote provider doctor
 *   nebis remote publish <proposal-id> --write
 *   nebis remote pull "keyword"
 */

import fs from 'node:fs'
import path from 'node:path'

const dir = process.env.NEBIS_REMOTE_DIR ? path.resolve(process.env.NEBIS_REMOTE_DIR) : ''
const teamRepoRoot =
  dir && fs.existsSync(path.join(dir, 'nebis-team.json'))
    ? dir
    : dir && path.basename(dir) === 'assets' && fs.existsSync(path.join(path.dirname(dir), 'nebis-team.json'))
      ? path.dirname(dir)
      : null
const assetsDir = teamRepoRoot ? path.join(teamRepoRoot, 'assets') : dir

function readStdin() {
  return new Promise((resolve) => {
    let buf = ''
    process.stdin.setEncoding('utf8')
    process.stdin.on('data', (chunk) => { buf += chunk })
    process.stdin.on('end', () => resolve(buf))
  })
}

function indexPath() {
  return path.join(assetsDir, 'index.json')
}

function loadIndex() {
  if (!assetsDir || !fs.existsSync(indexPath())) return { pages: {} }
  try {
    const parsed = JSON.parse(fs.readFileSync(indexPath(), 'utf8'))
    return parsed && typeof parsed === 'object' && parsed.pages ? parsed : { pages: {} }
  } catch {
    return { pages: {} }
  }
}

function saveIndex(idx) {
  fs.mkdirSync(assetsDir, { recursive: true })
  fs.writeFileSync(indexPath(), JSON.stringify(idx, null, 2) + '\n')
}

function safeSlugPath(slug) {
  const clean = String(slug ?? 'page').replace(/[^a-zA-Z0-9/_-]/g, '-').replace(/^\/+|\/+$/g, '')
  const rel = `${clean || 'page'}.md`
  const full = path.resolve(assetsDir, rel)
  if (!full.startsWith(assetsDir + path.sep)) throw new Error('slug escapes NEBIS_REMOTE_DIR')
  return { rel, full }
}

function reply(obj) {
  process.stdout.write(JSON.stringify(obj) + '\n')
}

const raw = (await readStdin()).trim()
if (!raw) {
  reply({ ok: false, detail: 'empty stdin payload' })
  process.exit(1)
}

let req
try {
  req = JSON.parse(raw)
} catch (err) {
  reply({ ok: false, detail: `invalid JSON: ${err.message}` })
  process.exit(1)
}

const { action, payload = {} } = req

if (action === 'detect') {
  reply({ ok: Boolean(dir), available: Boolean(dir), label: `directory provider (${dir || 'unset'})` })
} else if (action === 'doctor') {
  if (!dir) {
    reply({
      ok: false,
      checks: [{ id: 'remote-dir', status: 'fail', detail: 'NEBIS_REMOTE_DIR is not set', fix: 'export NEBIS_REMOTE_DIR=/path/to/shared/folder' }],
    })
  } else {
    reply({
      ok: true,
      teamRepoRoot,
      assetsDir,
      checks: [
        {
          id: 'remote-dir',
          status: 'ok',
          detail: teamRepoRoot
            ? `team repository: ${teamRepoRoot}; target directory: ${assetsDir}`
            : `target directory: ${assetsDir}`,
        },
      ],
    })
  }
} else if (action === 'publish') {
  if (!assetsDir) {
    reply({ ok: false, rc: 1, detail: 'NEBIS_REMOTE_DIR is not set' })
  } else {
    const slug = String(payload.slug ?? 'nebis-page')
    const body = String(payload.body ?? '')
    const { full, rel } = safeSlugPath(slug)
    fs.mkdirSync(path.dirname(full), { recursive: true })
    fs.writeFileSync(full, body, 'utf8')
    const now = new Date().toISOString()
    const idx = loadIndex()
    const title = body.split(/\r?\n/).find((l) => l.startsWith('# '))?.slice(2).trim() || slug
    idx.pages[slug] = { slug, title, file: rel, updatedAt: now }
    saveIndex(idx)
    reply({ ok: true, rc: 0, slug, file: rel, updatedAt: now })
  }
} else if (action === 'verify') {
  if (!assetsDir) {
    reply({ state: 'unreachable', detail: 'NEBIS_REMOTE_DIR is not set', remote: null })
  } else {
    const slug = String(payload.slug ?? '')
    const bodyHash = String(payload.bodyHash ?? '')
    const proposalId = String(payload.proposalId ?? '')
    const idx = loadIndex()
    const meta = idx.pages[slug]
    if (!meta) {
      reply({ state: 'missing', detail: `no page found for slug ${slug}`, remote: null })
    } else {
      const full = path.join(assetsDir, meta.file)
      if (!fs.existsSync(full)) {
        reply({ state: 'missing', detail: `indexed file missing: ${meta.file}`, remote: null })
      } else {
        const text = fs.readFileSync(full, 'utf8')
        const hasId = !proposalId || text.includes(proposalId)
        const hasHash = !bodyHash || text.includes(bodyHash)
        if (hasId && hasHash) {
          reply({ state: 'verified', detail: null, remote: { slug, title: meta.title, dedupedInto: false, updatedAt: meta.updatedAt } })
        } else {
          reply({ state: 'conflict', detail: 'remote page body differs from proposal marker/hash', remote: { slug, title: meta.title, updatedAt: meta.updatedAt } })
        }
      }
    }
  }
} else if (action === 'query') {
  const q = String(payload.text ?? '').trim().toLowerCase()
  const limit = Number(payload.limit ?? 10)
  const idx = loadIndex()
  const hits = []
  for (const meta of Object.values(idx.pages)) {
    const full = path.join(assetsDir, meta.file)
    if (!fs.existsSync(full)) continue
    const text = fs.readFileSync(full, 'utf8')
    if (!q || `${meta.slug} ${meta.title} ${text}`.toLowerCase().includes(q)) {
      hits.push({ slug: meta.slug, title: meta.title, text: text.slice(0, 1200), score: 1, chunk: 0, updatedAt: meta.updatedAt })
    }
  }
  reply({ ok: true, teamSeen: true, hits: hits.slice(0, limit), full: hits.length > limit })
} else if (action === 'listPages') {
  const limit = Number(payload.limit ?? 10)
  const idx = loadIndex()
  const pages = Object.values(idx.pages)
    .sort((a, b) => String(b.updatedAt ?? '').localeCompare(String(a.updatedAt ?? '')))
    .slice(0, limit)
  reply({ ok: true, teamSeen: true, pages })
} else if (action === 'withdraw') {
  reply({ supported: false, detail: 'directory provider does not auto-delete published files; remove manually via Git' })
} else {
  reply({ ok: false, detail: `unsupported action: ${action}` })
}
