import fs from 'node:fs'
import path from 'node:path'
import { layout, readUsage, readQueueSince } from './store.mjs'
import { isExplicitCorrection, projectOf } from './observations.mjs'
import { findProjectRoot } from './scope.mjs'
import { isFixture } from './lifecycle.mjs'
import { appendJsonl, readJsonl, sha256, shortSessionId } from './util.mjs'

const day = 86400000
const digest = (value) => sha256(value).slice(0, 24)
const directory = (scope, cwd) => path.join(layout(scope, { cwd }).stats, 'recalls')
export const versionedId = /^(?:memory:[a-zA-Z0-9][\w-]{0,63}|skill:[a-z0-9][a-z0-9-]{0,63})@[a-f0-9]{12}$/

// 只保存会话与所在项目的摘要，不保存提示、正文、原始会话 ID 或机器路径。
export function exposureKey(tool, session, cwd) {
  if (!tool || typeof session !== 'string' || !session.trim()) return null
  return { tool, session: digest(shortSessionId(session)), project: digest(findProjectRoot(cwd) ?? path.resolve(cwd)) }
}

export function appendExposure(scope, cwd, key, selected, now, headerBytes = 0) {
  const ts = new Date(now).toISOString()
  const items = selected.map(({ knowledgeId, bytes, estimatedTokens }) => ({ knowledgeId, bytes, estimatedTokens }))
  appendJsonl(path.join(directory(scope, cwd), `${ts.slice(0, 10)}.jsonl`), { ts, ...key, headerBytes, items })
}

export function exposureWindow(scope, cwd, start, now, warnings) {
  const rows = []
  const dir = directory(scope, cwd)
  let files
  try {
    files = fs.readdirSync(dir)
  } catch (err) {
    if (err.code !== 'ENOENT') warnings.add('Unreadable recall history.')
    return rows
  }
  for (const name of files) {
    if (!/^\d{4}-\d{2}-\d{2}\.jsonl$/.test(name) || Date.parse(name.slice(0, 10)) + day <= start) continue
    try {
      for (const row of readJsonl(path.join(dir, name))) {
        const ts = Date.parse(row?.ts)
        if (!Number.isFinite(ts) || !['zcode', 'claude-code'].includes(row.tool) ||
            ![row.session, row.project].every((v) => /^[a-f0-9]{24}$/.test(v)) || !Array.isArray(row.items) ||
            !row.items.every((item) => versionedId.test(item?.knowledgeId) && Number.isSafeInteger(item.bytes) &&
              item.bytes > 0 && Number.isSafeInteger(item.estimatedTokens) && item.estimatedTokens > 0)) {
          warnings.add('Skipped invalid recall entries.')
          continue
        }
        if (ts >= start && ts <= now) rows.push(row)
      }
    } catch {
      warnings.add('Skipped an unreadable day of recall history.')
    }
  }
  return rows
}

export function sessionHistory(scope, cwd, key, now, warnings) {
  const items = key ? exposureWindow(scope, cwd, now - day, now, warnings)
    .filter((r) => r.session === key.session && r.project === key.project && r.tool === key.tool)
    .flatMap((r) => r.items) : []
  return { seen: new Set(items.map((i) => i.knowledgeId)), bytes: items.reduce((n, i) => n + i.bytes, 0) }
}

const sessionKey = (r) => JSON.stringify([r.tool, r.project, r.session])

export function buildEffects(scope, cwd, { days = 30, now = Date.now(), rows } = {}) {
  const warnings = new Set()
  const start = now - days * day
  const window = { days, start: new Date(start).toISOString(), end: new Date(now).toISOString() }
  const groups = new Map()
  let fixedBytes = 0
  const sessions = new Map()
  const ids = new Map()
  const history = exposureWindow(scope, cwd, start, now, warnings)
  for (const event of history) {
    const key = sessionKey(event)
    if (!sessions.has(key)) {
      const session = { key, ...event, versions: new Map(), events: [], reads: [] }
      sessions.set(key, session)
      const matches = ids.get(event.session) ?? []
      matches.push(session)
      ids.set(event.session, matches)
    }
    fixedBytes += Number.isSafeInteger(event.headerBytes) && event.headerBytes > 0 ? event.headerBytes : 0
    for (const item of event.items) {
      const id = item.knowledgeId
      const versions = sessions.get(key).versions
      versions.set(id, Math.min(versions.get(id) ?? Infinity, Date.parse(event.ts)))
      if (!groups.has(id)) groups.set(id, { knowledgeId: id, exposures: 0, bytes: 0, estimatedTokens: 0, first: new Map() })
      const group = groups.get(id)
      group.exposures++
      group.bytes += item.bytes
      group.estimatedTokens += item.estimatedTokens
      group.first.set(key, Math.min(group.first.get(key) ?? Infinity, Date.parse(event.ts)))
    }
  }
  if (history.length) {
    const project = scope === 'project' ? findProjectRoot(cwd) : null
    const records = rows ?? readQueueSince(scope, start, { cwd, onError: () => warnings.add('Incomplete host queue.') })
    for (const row of records) {
      if (row?.source !== 'native-hook' || typeof row.session !== 'string' || isFixture(row) || !Array.isArray(row.signals)) continue
      const root = projectOf(row, project) ?? (!row.project && typeof row.cwd === 'string' ? row.cwd : null)
      if (!root || Date.parse(row.ts) > now) continue
      const key = sessionKey({ tool: row.tool, project: digest(root), session: digest(row.session) })
      sessions.get(key)?.events.push(row)
    }
    for (const read of readUsage(scope, { cwd, onError: () => warnings.add('Incomplete read log.') })) {
      if (read?.scope !== scope || typeof read.session !== 'string' || !['skill', 'memory'].includes(read.kind) || isFixture(read)) continue
      const matches = ids.get(digest(read.session))?.filter((s) => !read.tool || s.tool === read.tool)
      if (matches?.length === 1 && Date.parse(read.ts) <= now) matches[0].reads.push(read)
    }
  }
  const items = []
  for (const { first, ...item } of groups.values()) {
    const [name, version] = item.knowledgeId.split('@')
    const stats = { sessions: first.size, readSessions: 0, observedSessions: 0, failedSessions: 0, correctedSessions: 0, coExposedSessions: 0 }
    for (const [key, at] of first) {
      const session = sessions.get(key)
      const matching = session.reads.filter((r) => `${r.kind}:${r.name}` === name && Date.parse(r.ts) >= at && r.version === version)
      if (matching.length) stats.readSessions++
      const replaced = [...session.versions].find(([id, ts]) => id.startsWith(name + '@') && ts > at)
      const later = session.events.filter((e) => Date.parse(e.ts) > at && (!replaced || Date.parse(e.ts) < replaced[1]))
      if (later.length) stats.observedSessions++
      if (later.some((e) => e.signals.some((s) => s?.type === 'S1'))) stats.failedSessions++
      if (later.some((e) => e.signals.some(isExplicitCorrection))) stats.correctedSessions++
      if (session.versions.size > 1) stats.coExposedSessions++
    }
    items.push({ ...item, ...stats })
  }
  items.sort((a, b) => b.bytes - a.bytes || a.knowledgeId.localeCompare(b.knowledgeId))
  return { scope, window, items, fixedBytes, warnings: [...warnings], note: 'Hook output is exposure. fixedBytes is the per-injection prompt header, not attributable to one entry. Reads require a matching session and version. Later signals are associations only. Estimated tokens are not billed usage.' }
}
