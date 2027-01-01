#!/usr/bin/env node
/**
 * Optional local-only write-back bridge server for `nebis ui`.
 *
 * Lives outside `packages/cli/src` and `packages/cli/bin` so the core CLI
 * stays 100% free of network imports and background servers.
 *
 * Security boundaries:
 *   - Binds strictly to 127.0.0.1 (never 0.0.0.0).
 *   - Every request must carry a local Host header (DNS-rebinding defence).
 *   - Every /api call requires the per-server token embedded in /bridge.js, so
 *     reads need the same proof as writes; POST additionally requires
 *     `X-Nebis-UI: 1` + `application/json`.
 *   - Rejects cross-origin API calls (checks Origin against localhost/127.0.0.1:<port>)
 *   - Delegates every read/write to `nebis` CLI with fixed `cwd` and never passes `--force`.
 *
 * Usage:
 *   node packages/cli/ui/server.mjs [--port 4173] [--scope project|user] [--locale zh|en]
 */

import { spawnSync } from 'node:child_process'
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

import { defaultWriteScope, scopeRoot } from '../dist/scope.js'

const CLI_BIN = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'nebis.mjs')
const PROPOSAL_ID = /^p-\d{8}-\d{3}$/
const GOVERN_ID = /^(?:memory:[A-Za-z0-9][A-Za-z0-9_-]*|skill:[a-z0-9][a-z0-9-]{0,63})@[a-f0-9]{12}$/
const GOVERN_ACTIONS = new Set(['revise', 'pause', 'demote', 'archive', 'resume'])
const SKILL_NAME = /^[a-z0-9][a-z0-9-]{0,63}$/
const QUARANTINE_ACTIONS = new Set(['quarantine', 'unquarantine'])
const QUARANTINE_TOKEN_TTL_MS = 10 * 60 * 1000
const MAX_QUARANTINE_TOKENS = 64
const REVIEW_TOKEN = /^[a-f0-9]{64}$/
const CALENDAR_DAY = /^\d{4}-\d{2}-\d{2}$/
const MAX_BODY = 256 * 1024

function calendarDay(value) {
  if (typeof value !== 'string' || !CALENDAR_DAY.test(value)) return false
  const parsed = Date.parse(`${value}T00:00:00Z`)
  return Number.isFinite(parsed) && new Date(parsed).toISOString().slice(0, 10) === value
}

function plainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function validateGovernInput(raw) {
  if (!plainObject(raw)) throw new Error('request body must be a JSON object')
  const allowed = new Set(['id', 'action', 'reason', 'text', 'validUntil', 'reviewToken'])
  for (const key of Object.keys(raw)) {
    if (!allowed.has(key)) throw new Error(`unknown field: ${key}`)
  }
  if (typeof raw.id !== 'string' || !GOVERN_ID.test(raw.id)) throw new Error('invalid knowledge id')
  if (!GOVERN_ACTIONS.has(raw.action)) throw new Error('invalid action')
  if (typeof raw.reason !== 'string' || !raw.reason.trim() || raw.reason.length > 300 ||
      /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(raw.reason)) {
    throw new Error('reason is required (max 300 chars, no control characters)')
  }
  if (raw.action !== 'revise' && (raw.text !== undefined || raw.validUntil !== undefined)) {
    throw new Error('text and validUntil are only allowed with action revise')
  }
  if (raw.action === 'revise') {
    const isMemory = raw.id.startsWith('memory:')
    if (raw.text !== undefined && (typeof raw.text !== 'string' || !raw.text.trim() || raw.text.length > 256 * 1024)) {
      throw new Error('invalid revised text')
    }
    if (raw.validUntil !== undefined && (!isMemory || !calendarDay(raw.validUntil))) {
      throw new Error('validUntil must be a real YYYY-MM-DD date and is only valid for memory revisions')
    }
    if (!raw.text && !raw.validUntil) throw new Error('revise requires text or validUntil')
  }
  if (raw.reviewToken !== undefined && (typeof raw.reviewToken !== 'string' || !REVIEW_TOKEN.test(raw.reviewToken))) {
    throw new Error('invalid reviewToken')
  }
  return raw
}

function validateQuarantineInput(raw, { requireReviewToken = false } = {}) {
  if (!plainObject(raw)) throw new Error('request body must be a JSON object')
  const allowed = new Set(['skill', 'action', 'reason', 'reviewToken'])
  for (const key of Object.keys(raw)) {
    if (!allowed.has(key)) throw new Error(`unknown field: ${key}`)
  }
  if (typeof raw.skill !== 'string' || !SKILL_NAME.test(raw.skill)) throw new Error('invalid skill name')
  if (!QUARANTINE_ACTIONS.has(raw.action)) throw new Error('invalid action')
  if (typeof raw.reason !== 'string') {
    throw new Error('reason is required (1-300 chars, no control characters)')
  }
  if (/[\x00-\x1f\x7f]/.test(raw.reason)) {
    throw new Error('reason must not contain control characters')
  }
  const reason = raw.reason.trim()
  if (!reason || reason.length > 300) {
    throw new Error('reason is required (1-300 chars, no control characters)')
  }
  if (raw.reviewToken !== undefined && (typeof raw.reviewToken !== 'string' || !REVIEW_TOKEN.test(raw.reviewToken))) {
    throw new Error('invalid reviewToken')
  }
  if (requireReviewToken && !raw.reviewToken) throw new Error('reviewToken is required')
  return {
    skill: raw.skill,
    action: raw.action,
    reason,
    ...(raw.reviewToken ? { reviewToken: raw.reviewToken } : {}),
  }
}

function auditSnapshot(report) {
  const rows = Array.isArray(report?.rows) ? report.rows : []
  const candidates = rows.filter((row) => row && row.stale === true)
    .sort((a, b) => String(a.id).localeCompare(String(b.id)))
  // `ageDays` is derived from the time of the read, not audited state. Every
  // other field is part of what the reviewer saw: claims, evidence strength,
  // use state and lifecycle can all change before apply, so the one-time token
  // has to be invalidated when any of them changes. Hash the full rows instead
  // of an allow-list so new audit fields are covered by default.
  const stable = candidates.map((row) => {
    const { ageDays: _ageDays, ...state } = row
    return stableSnapshotValue(state)
  })
  const snapshotHash = createHash('sha256').update(JSON.stringify(stable)).digest('hex')
  return { candidates, snapshotHash }
}

function stableSnapshotValue(value) {
  if (Array.isArray(value)) return value.map(stableSnapshotValue)
  if (!value || typeof value !== 'object') return value
  const sorted = {}
  for (const key of Object.keys(value).sort()) {
    if (value[key] !== undefined) sorted[key] = stableSnapshotValue(value[key])
  }
  return sorted
}

/** @param {string[]} args @param {{ cwd?: string; input?: string | null }} [opts] */
function runCli(args, { cwd = undefined, input = undefined } = {}) {
  return spawnSync(process.execPath, [CLI_BIN, ...args], {
    cwd,
    input: input ?? undefined,
    encoding: 'utf8',
    timeout: 15000,
    maxBuffer: 4 * 1024 * 1024,
  })
}

function parseJsonResult(res) {
  const stdout = String(res.stdout ?? '').trim()
  const stderr = String(res.stderr ?? '').trim()
  if (stdout) {
    try {
      return { ok: res.status === 0, status: res.status === 0 ? 200 : 400, data: JSON.parse(stdout) }
    } catch {
      /* fall through */
    }
  }
  return { ok: false, status: 400, data: { error: stderr || `nebis exited with ${res.status}`, code: res.status ?? 1 } }
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let bytes = 0
    const chunks = []
    req.on('data', (chunk) => {
      bytes += chunk.length
      if (bytes > MAX_BODY) {
        reject(new Error('payload too large'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

function tokensMatch(provided, expected) {
  if (typeof provided !== 'string' || typeof expected !== 'string') return false
  const a = Buffer.from(provided, 'utf8')
  const b = Buffer.from(expected, 'utf8')
  return a.length === b.length && timingSafeEqual(a, b)
}

function sendJson(res, status, data) {
  const body = JSON.stringify(data)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'cross-origin-resource-policy': 'same-origin',
  })
  res.end(body)
}

function bridgeJs(token) {
  return `
(function () {
  var token = ${JSON.stringify(token)};
  function post(url, body) {
    return fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-nebis-ui': '1', 'x-nebis-ui-token': token },
      body: JSON.stringify(body || {}),
    }).then(function (r) {
      return r.json().then(function (d) {
        if (!r.ok) throw new Error(d.error || ('HTTP ' + r.status));
        return d;
      });
    });
  }
  window.__nebisBridge = {
    mode: 'local-write',
    reload: function () {
      return fetch('/api/data', { headers: { 'x-nebis-ui': '1', 'x-nebis-ui-token': token } }).then(function (r) {
        return r.json().then(function (d) {
          if (!r.ok) throw new Error(d.error || ('HTTP ' + r.status));
          return d;
        });
      });
    },
    capture: function (entry) { return post('/api/capture', entry); },
    accept: function (id) { return post('/api/accept', { id: id }); },
    reject: function (id, reason) { return post('/api/reject', { id: id, reason: reason || 'dismissed in UI' }); },
    exportPlan: function () { return post('/api/export', {}); },
    exportNow: function () { return post('/api/export', { write: true }); },
    governPreview: function (input) { return post('/api/knowledge/govern/preview', input); },
    governApply: function (input) { return post('/api/knowledge/govern/apply', input); },
    rollbackPreview: function () { return post('/api/audit/rollback/preview', {}); },
    rollbackApply: function (input) { return post('/api/audit/rollback/apply', input); },
    quarantinePreview: function (input) { return post('/api/quarantine/preview', input); },
    quarantineApply: function (input) { return post('/api/quarantine/apply', input); },
  };
  window.dispatchEvent(new Event('nebis-bridge-ready'));
})();
`
}

export function createUiServer({ cwd = process.cwd(), scope = null, locale = 'zh', days = 30 } = {}) {
  const baseArgs = () => {
    const a = []
    if (scope === 'project' || scope === 'user') a.push('--scope', scope)
    if (locale === 'zh' || locale === 'en') a.push('--locale', locale)
    return a
  }
  const scopeArgs = () => (scope === 'project' || scope === 'user' ? ['--scope', scope] : [])
  // The bridge is allowed to omit --scope. Capture the scope and root the CLI
  // actually resolves for each audit request instead of letting a rollback
  // token stand for whatever store the default resolves to at apply time.
  const auditScope = () => {
    const current = scope === 'project' || scope === 'user' ? scope : defaultWriteScope({ cwd })
    return { scope: current, root: scopeRoot(current, { cwd }), args: ['--scope', current] }
  }
  const rollbackTokens = new Map()
  const quarantineTokens = new Map()

  let boundPort = 0
  // Per-server secret injected into the bridge script. Host validation is the
  // primary DNS-rebinding defence; the token keeps a page that did not load
  // this server's script from driving its read/write API by a blind request.
  const uiToken = randomBytes(24).toString('hex')
  const isAllowedHost = (host) => {
    const value = String(host ?? '').toLowerCase()
    const allowed = new Set([`127.0.0.1:${boundPort}`, `localhost:${boundPort}`])
    if (boundPort === 80) {
      allowed.add('127.0.0.1')
      allowed.add('localhost')
    }
    return allowed.has(value)
  }
  const isAllowedOrigin = (origin) => {
    if (!origin) return true
    return origin === `http://127.0.0.1:${boundPort}` || origin === `http://localhost:${boundPort}`
  }

  const server = http.createServer(async (req, res) => {
    const url = (req.url ?? '/').split('?')[0]
    const method = req.method ?? 'GET'

    if (!isAllowedHost(req.headers.host)) {
      return sendJson(res, 403, { error: 'invalid Host header' })
    }

    if (method === 'GET' && url === '/') {
      const rendered = runCli(['ui', '--html', '--days', String(days), ...baseArgs()], { cwd })
      if (rendered.status !== 0) {
        return sendJson(res, 500, { error: rendered.stderr.trim() || 'failed to render UI' })
      }
      const html = rendered.stdout
        .replace(
          "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data:",
          "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline' 'self'; connect-src 'self'; img-src data:",
        )
        .replace('</body>', '<script src="/bridge.js"></script>\n</body>')
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
        'x-frame-options': 'DENY',
        'cross-origin-resource-policy': 'same-origin',
        'content-security-policy':
          "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline' 'self'; connect-src 'self'; img-src data:; frame-ancestors 'none'",
      })
      res.end(html)
      return
    }

    if (method === 'GET' && url === '/bridge.js') {
      const fetchSite = req.headers['sec-fetch-site']
      if (typeof fetchSite === 'string' && fetchSite !== 'same-origin') {
        return sendJson(res, 403, { error: 'cross-site bridge script request refused' })
      }
      res.writeHead(200, {
        'content-type': 'text/javascript; charset=utf-8',
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
        'cross-origin-resource-policy': 'same-origin',
      })
      res.end(bridgeJs(uiToken))
      return
    }

    if (url.startsWith('/api/')) {
      const origin = req.headers.origin
      if (!isAllowedOrigin(origin)) return sendJson(res, 403, { error: 'cross-origin request refused' })
      if (!tokensMatch(req.headers['x-nebis-ui-token'], uiToken)) {
        return sendJson(res, 403, { error: 'missing or invalid X-Nebis-UI-Token header' })
      }
      if (method === 'POST') {
        if (req.headers['x-nebis-ui'] !== '1') return sendJson(res, 403, { error: 'missing X-Nebis-UI header' })
        const ctype = String(req.headers['content-type'] ?? '')
        if (!ctype.startsWith('application/json')) return sendJson(res, 415, { error: 'expected application/json' })
      }
    }

    if (method === 'GET' && url === '/api/data') {
      const out = parseJsonResult(runCli(['ui', '--json', '--days', String(days), ...baseArgs()], { cwd }))
      return sendJson(res, out.status, out.data)
    }

    if (method === 'POST' && url === '/api/capture') {
      try {
        const raw = await readBody(req)
        const entry = JSON.parse(raw || '{}')
        const out = parseJsonResult(
          runCli(['import', '--draft', '--write', '--json', ...baseArgs()], { cwd, input: JSON.stringify(entry) }),
        )
        return sendJson(res, out.status, out.data)
      } catch (err) {
        return sendJson(res, 400, { error: err.message })
      }
    }

    if (method === 'POST' && url === '/api/accept') {
      try {
        const { id } = JSON.parse((await readBody(req)) || '{}')
        if (typeof id !== 'string' || !PROPOSAL_ID.test(id)) return sendJson(res, 400, { error: 'invalid proposal id' })
        const out = parseJsonResult(runCli(['proposal', 'accept', id, '--json', ...baseArgs()], { cwd }))
        return sendJson(res, out.status, out.data)
      } catch (err) {
        return sendJson(res, 400, { error: err.message })
      }
    }

    if (method === 'POST' && url === '/api/reject') {
      try {
        const { id, reason } = JSON.parse((await readBody(req)) || '{}')
        if (typeof id !== 'string' || !PROPOSAL_ID.test(id)) return sendJson(res, 400, { error: 'invalid proposal id' })
        const cleaned = typeof reason === 'string' ? reason.replace(/[\x00-\x1f\x7f]/g, ' ').trim() : ''
        const safeReason = cleaned ? cleaned.slice(0, 200) : 'dismissed in UI'
        const out = parseJsonResult(runCli(['proposal', 'reject', id, '--reason', safeReason, '--json', ...baseArgs()], { cwd }))
        return sendJson(res, out.status, out.data)
      } catch (err) {
        return sendJson(res, 400, { error: err.message })
      }
    }

    if (method === 'POST' && url === '/api/export') {
      let request
      try {
        request = JSON.parse((await readBody(req)) || '{}')
      } catch (err) {
        return sendJson(res, 400, { error: err.message })
      }
      const write = request?.write === true
      const cliRes = runCli(['export', ...(write ? ['--write'] : []), '--json', ...baseArgs()], { cwd })
      const out = parseJsonResult(cliRes)
      // A dry run with refused paths still carries the plan the page needs.
      // Keep it a successful preview so the UI can show the conflicts and
      // disable its confirm button; an actual write stays a failed request.
      if (!write && cliRes.status === 5 && out.data && typeof out.data === 'object' && Array.isArray(out.data.plans)) {
        out.ok = true
        out.status = 200
      }
      if (!out.ok && out.data && typeof out.data === 'object' && !out.data.error) {
        const plans = Array.isArray(out.data.plans) ? out.data.plans : []
        const refused = plans.filter((p) => p.action === 'conflict' || p.action === 'error').length
        out.data.error = refused > 0
          ? `${refused} path(s) refused (existing files were not overwritten)`
          : `nebis export exited with ${cliRes.status ?? 1}`
      }
      return sendJson(res, out.status, out.data)
    }

    if (method === 'POST' && url === '/api/knowledge/govern/preview') {
      try {
        const input = validateGovernInput(JSON.parse((await readBody(req)) || '{}'))
        const payload = {
          action: input.action,
          ids: [input.id],
          reason: input.reason,
          ...(input.text === undefined ? {} : { text: input.text }),
          ...(input.validUntil === undefined ? {} : { validUntil: input.validUntil }),
        }
        const out = parseJsonResult(
          runCli(['knowledge', 'govern', ...scopeArgs(), '--json'], { cwd, input: JSON.stringify(payload) }),
        )
        return sendJson(res, out.status, out.data)
      } catch (err) {
        return sendJson(res, 400, { error: err.message })
      }
    }

    if (method === 'POST' && url === '/api/knowledge/govern/apply') {
      try {
        const input = validateGovernInput(JSON.parse((await readBody(req)) || '{}'))
        if (!input.reviewToken) return sendJson(res, 400, { error: 'reviewToken is required' })
        const payload = {
          action: input.action,
          ids: [input.id],
          reason: input.reason,
          reviewToken: input.reviewToken,
          ...(input.text === undefined ? {} : { text: input.text }),
          ...(input.validUntil === undefined ? {} : { validUntil: input.validUntil }),
        }
        const out = parseJsonResult(
          runCli(['knowledge', 'govern', ...scopeArgs(), '--write', '--json'], { cwd, input: JSON.stringify(payload) }),
        )
        return sendJson(res, out.status, out.data)
      } catch (err) {
        return sendJson(res, 400, { error: err.message })
      }
    }

    if (method === 'POST' && url === '/api/quarantine/preview') {
      try {
        const input = validateQuarantineInput(JSON.parse((await readBody(req)) || '{}'))
        const resolved = auditScope()
        const out = parseJsonResult(
          runCli(['skills', input.action, input.skill, '--reason', input.reason, ...resolved.args, '--json'], { cwd }),
        )
        if (!out.ok) return sendJson(res, out.status, out.data)
        const now = Date.now()
        for (const [token, entry] of quarantineTokens) {
          if (entry.expiresAt <= now) quarantineTokens.delete(token)
        }
        while (quarantineTokens.size >= MAX_QUARANTINE_TOKENS) {
          const oldest = quarantineTokens.keys().next().value
          if (oldest === undefined) break
          quarantineTokens.delete(oldest)
        }
        const reviewToken = randomBytes(32).toString('hex')
        quarantineTokens.set(reviewToken, {
          skill: input.skill,
          action: input.action,
          reason: input.reason,
          scope: resolved.scope,
          root: resolved.root,
          expiresAt: now + QUARANTINE_TOKEN_TTL_MS,
        })
        return sendJson(res, 200, { ok: true, preview: out.data, reviewToken })
      } catch (err) {
        return sendJson(res, 400, { error: err.message })
      }
    }

    if (method === 'POST' && url === '/api/quarantine/apply') {
      try {
        const input = validateQuarantineInput(JSON.parse((await readBody(req)) || '{}'), { requireReviewToken: true })
        const issued = quarantineTokens.get(input.reviewToken)
        if (!issued || issued.expiresAt <= Date.now()) {
          quarantineTokens.delete(input.reviewToken)
          return sendJson(res, 409, { error: 'invalid or expired reviewToken; preview again', code: 409 })
        }
        const resolved = auditScope()
        if (
          issued.skill !== input.skill ||
          issued.action !== input.action ||
          issued.reason !== input.reason ||
          issued.scope !== resolved.scope ||
          issued.root !== resolved.root
        ) {
          quarantineTokens.delete(input.reviewToken)
          return sendJson(res, 409, { error: 'quarantine preview does not match this request; preview again', code: 409 })
        }
        quarantineTokens.delete(input.reviewToken)
        const out = parseJsonResult(
          runCli(
            ['skills', input.action, input.skill, '--reason', input.reason, ...resolved.args, '--write', '--json'],
            { cwd },
          ),
        )
        if (!out.ok) return sendJson(res, out.status, out.data)
        return sendJson(res, 200, { ok: true, applied: out.data })
      } catch (err) {
        return sendJson(res, 400, { error: err.message })
      }
    }

    if (method === 'POST' && url === '/api/audit/rollback/preview') {
      try {
        const request = JSON.parse((await readBody(req)) || '{}')
        if (!plainObject(request) || Object.keys(request).length > 0) {
          return sendJson(res, 400, { error: 'rollback preview takes an empty JSON object' })
        }
        const resolved = auditScope()
        const out = parseJsonResult(runCli(['audit', ...resolved.args, '--json'], { cwd }))
        if (!out.ok) return sendJson(res, out.status, out.data)
        const { candidates, snapshotHash } = auditSnapshot(out.data)
        const now = Date.now()
        for (const [token, entry] of rollbackTokens) {
          if (Date.parse(entry.expiresAt) <= now) rollbackTokens.delete(token)
        }
        while (rollbackTokens.size >= 100) {
          const oldest = rollbackTokens.keys().next().value
          if (oldest === undefined) break
          rollbackTokens.delete(oldest)
        }
        const reviewToken = randomBytes(32).toString('hex')
        const expiresAt = new Date(now + 15 * 60 * 1000).toISOString()
        rollbackTokens.set(reviewToken, {
          scope: resolved.scope,
          root: resolved.root,
          snapshotHash,
          expiresAt,
        })
        return sendJson(res, 200, { candidates, snapshotHash, reviewToken, expiresAt })
      } catch (err) {
        return sendJson(res, 400, { error: err.message })
      }
    }

    if (method === 'POST' && url === '/api/audit/rollback/apply') {
      try {
        const request = JSON.parse((await readBody(req)) || '{}')
        if (!plainObject(request) || Object.keys(request).some((key) => key !== 'reviewToken')) {
          return sendJson(res, 400, { error: 'rollback apply accepts only reviewToken' })
        }
        if (typeof request.reviewToken !== 'string' || !REVIEW_TOKEN.test(request.reviewToken)) {
          return sendJson(res, 400, { error: 'invalid reviewToken' })
        }
        const issued = rollbackTokens.get(request.reviewToken)
        if (!issued || Date.parse(issued.expiresAt) <= Date.now()) {
          rollbackTokens.delete(request.reviewToken)
          return sendJson(res, 400, { error: 'invalid or expired reviewToken' })
        }
        const resolved = auditScope()
        if (resolved.scope !== issued.scope || resolved.root !== issued.root) {
          rollbackTokens.delete(request.reviewToken)
          return sendJson(res, 409, { error: 'stale audit scope or store; preview again', code: 409 })
        }
        const preview = parseJsonResult(runCli(['audit', ...resolved.args, '--json'], { cwd }))
        if (!preview.ok) return sendJson(res, preview.status, preview.data)
        const current = auditSnapshot(preview.data)
        if (current.snapshotHash !== issued.snapshotHash) {
          rollbackTokens.delete(request.reviewToken)
          return sendJson(res, 409, { error: 'stale audit snapshot; preview again', code: 409 })
        }
        rollbackTokens.delete(request.reviewToken)
        const out = parseJsonResult(runCli(['audit', ...resolved.args, '--rollback', '--json'], { cwd }))
        return sendJson(res, out.status, out.data)
      } catch (err) {
        return sendJson(res, 400, { error: err.message })
      }
    }

    sendJson(res, 404, { error: 'not found' })
  })
  server.on('listening', () => {
    const address = server.address()
    if (address && typeof address === 'object') boundPort = address.port
  })

  return {
    server,
    listen(port = 4173) {
      return new Promise((resolve, reject) => {
        server.once('error', reject)
        server.listen(port, '127.0.0.1', () => {
          const addr = server.address()
          boundPort = addr && typeof addr === 'object' ? addr.port : port
          resolve({ host: '127.0.0.1', port: boundPort, url: `http://127.0.0.1:${boundPort}` })
        })
      })
    },
    close() {
      return new Promise((resolve) => server.close(() => resolve()))
    },
  }
}

const isMain = (() => {
  if (!process.argv[1]) return false
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url))
  } catch {
    return path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
  }
})()
if (isMain) {
  const parsed = parseArgs({
    options: {
      port: { type: 'string', default: '4173' },
      scope: { type: 'string' },
      locale: { type: 'string', default: 'zh' },
      days: { type: 'string', default: '30' },
      help: { type: 'boolean', short: 'h', default: false },
    },
  })
  if (parsed.values.help) {
    process.stdout.write(
      'nebis-ui: local-only write-back bridge for `nebis ui` (binds 127.0.0.1 only)\n\n' +
      'Usage: nebis-ui [--port 4173] [--scope project|user] [--locale zh|en] [--days 30]\n',
    )
    process.exit(0)
  }
  const port = Number(parsed.values.port)
  const ui = createUiServer({
    cwd: process.cwd(),
    scope: parsed.values.scope ?? null,
    locale: parsed.values.locale,
    days: Number(parsed.values.days) || 30,
  })
  const info = await ui.listen(Number.isInteger(port) && port >= 0 ? port : 4173)
  process.stdout.write(`nebis UI bridge listening on ${info.url} (127.0.0.1 only, Ctrl+C to stop)\n`)
}
