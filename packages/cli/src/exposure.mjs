import fs from 'node:fs'
import path from 'node:path'
import { layout, readUsage, readQueueSince } from './store.mjs'
import { isExplicitCorrection, projectOf } from './observations.mjs'
import { buildTasks } from './tasks.mjs'
import { findProjectRoot } from './scope.mjs'
import { isFixture } from './lifecycle.mjs'
import { appendJsonl, sha256, shortSessionId } from './util.mjs'

const day = 86400000
const digest = (value) => sha256(value).slice(0, 24)
const sourceId = (item) => item.scope ? `${item.scope}:${item.knowledgeId}` : item.knowledgeId
const directory = (scope, cwd) => path.join(layout(scope, { cwd }).stats, 'recalls')
export const versionedId = /^(?:memory:[a-zA-Z0-9][\w-]{0,63}|skill:[a-z0-9][a-z0-9-]{0,63})@[a-f0-9]{12}$/

// 只保存会话与所在项目的摘要，不保存提示、正文、原始会话 ID 或机器路径。
export function projectDigest(cwd) {
  return digest(findProjectRoot(cwd) ?? path.resolve(cwd))
}

export function exposureKey(tool, session, cwd) {
  if (!tool || typeof session !== 'string' || !session.trim()) return null
  return { tool, session: digest(shortSessionId(session)), project: projectDigest(cwd) }
}

export function appendExposure(scope, cwd, key, selected, now, headerBytes = 0) {
  const ts = new Date(now).toISOString()
  const items = selected.map(({ knowledgeId, bytes, estimatedTokens, scope: source }) => ({
    knowledgeId, bytes, estimatedTokens, ...(source && source !== scope ? { scope: source } : {}),
  }))
  const { tool, session, project, taskId } = key
  const task = taskId === undefined ? {} : { taskId: typeof taskId === 'string' && /^[a-f0-9]{24}$/.test(taskId) ? taskId : null }
  appendJsonl(path.join(directory(scope, cwd), `${ts.slice(0, 10)}.jsonl`), { ts, tool, session, project, ...task, headerBytes, items })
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
    if (!/^\d{4}-\d{2}-\d{2}\.jsonl$/.test(name)) continue
    const date = Date.parse(name.slice(0, 10))
    if (date + day <= start || date > now) continue
    try {
      // 单行损坏不能抹掉整天的曝光。未换行的末行即使可解析，继续追加也会拼坏日志。
      const text = fs.readFileSync(path.join(dir, name), 'utf8')
      if (text && !text.endsWith('\n')) warnings.add('Incomplete recall history tail.')
      for (const line of text.split('\n')) {
        if (!line.trim()) continue
        let row
        try { row = JSON.parse(line) } catch {
          warnings.add('Skipped invalid recall entries.')
          continue
        }
        const ts = typeof row?.ts === 'string' ? Date.parse(row.ts) : NaN
        if (!Number.isFinite(ts) || !['zcode', 'claude-code', 'codex', 'opencode', 'deepseek-harness'].includes(row.tool) ||
            (row.headerBytes !== undefined && (!Number.isSafeInteger(row.headerBytes) || row.headerBytes < 0)) ||
            ![row.session, row.project].every((v) => typeof v === 'string' && /^[a-f0-9]{24}$/.test(v)) || !Array.isArray(row.items) || !row.items.length ||
            !row.items.every((item) => typeof item?.knowledgeId === 'string' && versionedId.test(item.knowledgeId) &&
              (item.scope === undefined || (scope === 'project' && ['team', 'builtin', 'user'].includes(item.scope))) && Number.isSafeInteger(item.bytes) &&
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
  return rows.sort((a, b) => Date.parse(a.ts) - Date.parse(b.ts))
}

export function sessionHistory(scope, cwd, key, now, warnings) {
  const start = now - day
  const seen = new Set()
  let bytes = 0
  // 只用曝光日志判断额度是否可信，读取记录的告警不影响已消耗字节数。
  const historyWarnings = new Set()
  const events = exposureWindow(scope, cwd, start, now, historyWarnings)
  for (const warning of historyWarnings) warnings.add(warning)
  for (const event of events) {
    if (sessionKey(event) !== sessionKey(key)) continue
    bytes += Number.isSafeInteger(event.headerBytes) && event.headerBytes > 0 ? event.headerBytes : 0
    for (const item of event.items) {
      bytes += item.bytes
      seen.add(sourceId(item))
    }
  }
  for (const read of readUsage(scope, { cwd, onError: () => warnings.add('Incomplete read log.') })) {
    if (read?.scope !== scope || typeof read.session !== 'string' || digest(read.session) !== key.session ||
        (read.tool && read.tool !== key.tool) || (read.projectHash && read.projectHash !== key.project) ||
        (scope === 'user' && !read.projectHash) || isFixture(read)) continue
    const at = Date.parse(read.ts)
    const id = `${read.kind}:${read.name}@${read.version}`
    if (at >= start && at <= now && versionedId.test(id)) seen.add(id)
  }
  return { seen, bytes, incomplete: historyWarnings.size > 0 }
}

const sessionKey = (r) => JSON.stringify([r.tool, r.project, r.session])

// 同任务内，同来源的同名知识换版后关闭旧版区间。再次切回旧版时单独核对，再按任务去重。
function* versionWindows(exposures) {
  const windows = new Map()
  for (const event of exposures) for (const item of event.items) {
    const id = sourceId(item)
    const name = id.split('@')[0]
    const at = Date.parse(event.ts)
    if (!windows.has(name)) windows.set(name, [])
    const versions = windows.get(name)
    const last = versions.at(-1)
    if (last?.at !== at) versions.push({ id, at, count: 1 })
    else if (last.id === id) last.count++
    else last.id = null
  }
  for (const versions of windows.values()) for (let i = 0; i < versions.length; i++) {
    const current = versions[i]
    if (!current.id) continue
    while (versions[i + 1]?.id === current.id) current.count += versions[++i].count
    yield { ...current, until: versions[i + 1]?.at ?? Infinity }
  }
}

function taskEffects(groups, task, group) {
  if (!group.exposures) return
  const observations = group.rows.map((row) => ({ ts: Date.parse(row.ts), failed: row.signals.some((s) => s?.type === 'S1') }))
  for (const row of group.claudeUsage ?? []) if (row.ts) observations.push({ ts: Date.parse(row.ts) })
  for (const event of group.correctionEvents) observations.push(event)
  for (const { id, at, until, count } of versionWindows(group.exposures)) {
    const item = groups.get(id)
    item.assigned += count
    const evidence = item.evidence
    if (!evidence.has(task.id)) evidence.set(task.id, { taskId: task.id, read: null, observed: null, failed: null,
      corrected: null, postRead: null, postReadFlagged: null })
    const detail = evidence.get(task.id)
    let firstRead = Infinity
    for (const read of group.reads ?? []) {
      if (read.id === id && read.ts >= at && read.ts < until) firstRead = Math.min(firstRead, read.ts)
    }
    if (Number.isFinite(firstRead)) detail.read = true
    for (const row of observations) {
      if (!(row.ts > at && row.ts < until) || (row.knowledgeId && row.knowledgeId !== item.knowledgeId)) continue
      detail.observed = true
      if (row.failed) detail.failed = true
      else if (!group.unassignedFailure && row.failed === false) detail.failed ??= false
      if (row.corrected) detail.corrected = true
      else if (!group.unassignedCorrections && !task.corrected) detail.corrected ??= false
      if (row.ts > firstRead) {
        detail.postRead = true
        if (row.failed || row.corrected) detail.postReadFlagged = true
      }
    }
  }
}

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
      const id = sourceId(item)
      const versions = sessions.get(key).versions
      versions.set(id, Math.min(versions.get(id) ?? Infinity, Date.parse(event.ts)))
      if (!groups.has(id)) groups.set(id, { knowledgeId: item.knowledgeId, ...(item.scope ? { scope: item.scope } : {}), exposures: 0, bytes: 0, estimatedTokens: 0, first: new Map(), assigned: 0, evidence: new Map() })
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
      if (row?.source !== (['opencode', 'deepseek-harness'].includes(row?.tool) ? 'plugin' : 'native-hook') || typeof row.session !== 'string' || isFixture(row) || !Array.isArray(row.signals)) continue
      const root = projectOf(row, project) ?? (!row.project && typeof row.cwd === 'string' ? row.cwd : null)
      if (!root || Date.parse(row.ts) > now) continue
      const key = sessionKey({ tool: row.tool, project: digest(root), session: digest(row.session) })
      sessions.get(key)?.events.push(row)
    }
    const reads = readUsage(scope, { cwd, onError: () => warnings.add('Incomplete read log.') })
    const report = buildTasks(scope, cwd, { days, now, rows: records, evidenceRows: { exposures: history, reads },
      onTask: (task, group) => taskEffects(groups, task, group) })
    for (const warning of report.warnings) warnings.add(warning)
    for (const read of reads) {
      if (read?.scope !== scope || typeof read.session !== 'string' || !['skill', 'memory'].includes(read.kind) || isFixture(read)) continue
      const matches = ids.get(digest(read.session))?.filter((s) => (!read.tool || s.tool === read.tool) &&
        (!read.projectHash || s.project === read.projectHash) && (scope !== 'user' || read.projectHash))
      if (matches?.length === 1 && Date.parse(read.ts) <= now) matches[0].reads.push(read)
    }
  }
  const items = []
  for (const { first, assigned, evidence, ...item } of groups.values()) {
    const [name, version] = sourceId(item).split('@')
    const stats = { sessions: first.size, readSessions: 0, observedSessions: 0, failedSessions: 0, correctedSessions: 0, coExposedSessions: 0,
      postReadSessions: 0, postReadFlaggedSessions: 0 }
    for (const [key, at] of first) {
      const session = sessions.get(key)
      const replaced = [...session.versions].find(([id, ts]) => id.startsWith(name + '@') && ts > at)
      const until = replaced?.[1] ?? Infinity
      let firstRead = Infinity
      for (const read of session.reads) {
        if (item.scope || `${read.kind}:${read.name}` !== name || read.version !== version) continue
        const ts = Date.parse(read.ts)
        if (ts >= at && ts < until) firstRead = Math.min(firstRead, ts)
      }
      if (Number.isFinite(firstRead)) stats.readSessions++
      const later = session.events.filter((e) => Date.parse(e.ts) > at && Date.parse(e.ts) < until)
      const afterRead = later.filter((e) => Date.parse(e.ts) > firstRead)
      if (afterRead.length) stats.postReadSessions++
      if (afterRead.some((e) => e.signals.some((s) => s?.type === 'S1' || isExplicitCorrection(s)))) stats.postReadFlaggedSessions++
      if (later.length) stats.observedSessions++
      if (later.some((e) => e.signals.some((s) => s?.type === 'S1'))) stats.failedSessions++
      if (later.some((e) => e.signals.some(isExplicitCorrection))) stats.correctedSessions++
      if (session.versions.size > 1) stats.coExposedSessions++
    }
    const taskEvidence = [...evidence.values()].sort((a, b) => a.taskId.localeCompare(b.taskId))
    const count = (field) => taskEvidence.filter((row) => row[field] === true).length
    items.push({ ...item, ...stats, tasks: taskEvidence.length, readTasks: count('read'), observedTasks: count('observed'),
      failedTasks: count('failed'), correctedTasks: count('corrected'), postReadTasks: count('postRead'),
      postReadFlaggedTasks: count('postReadFlagged'), unattributedExposures: item.exposures - assigned, taskEvidence })
  }
  items.sort((a, b) => b.bytes - a.bytes || a.knowledgeId.localeCompare(b.knowledgeId))
  return { scope, window, items, fixedBytes, warnings: [...warnings], note: 'Exposure counts hook output. fixedBytes totals all headers. S1 and S2 follow exposure, postRead counts require a matching read first. Associations do not establish causality. Tokens are estimates.' }
}
