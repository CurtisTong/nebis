import { readUsage, readQueueSince } from './store.js'
import { isExplicitCorrection, projectOf } from './observations.js'
import { buildTasks } from './tasks.js'
import { findProjectRoot } from './scope.js'
import { isFixture } from './lifecycle.js'
import { sha256 } from './util.js'
import { exposureWindow, sessionKey, sourceId } from './exposure-key.js'

// 统计模块（曝光效果）保留原有导出面；共享的曝光键与日志原语在 exposure-key.mjs。
export { versionedId, projectDigest, exposureKey, appendExposure, exposureWindow, sessionHistory } from './exposure-key.js'

const day = 86400000
const digest = (value: any) => sha256(value).slice(0, 24)

// 同任务内，同来源的同名知识换版后关闭旧版区间。再次切回旧版时单独核对，再按任务去重。
function* versionWindows(exposures: any) {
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

function taskEffects(groups: any, task: any, group: any) {
  if (!group.exposures) return
  const observations = group.rows.map((row: any) => ({ ts: Date.parse(row.ts), failed: row.signals.some((s: any) => s?.type === 'S1') }))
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

export function buildEffects(scope: any, cwd: any, { days = 30, now = Date.now(), rows }: any = {}) {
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
    fixedBytes += Number.isSafeInteger(event.headerBytes) && (event.headerBytes ?? 0) > 0 ? event.headerBytes! : 0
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
      onTask: (task: any, group: any) => taskEffects(groups, task, group) })
    for (const warning of report.warnings) warnings.add(warning)
    for (const read of reads) {
      if (read?.scope !== scope || typeof read.session !== 'string' || !['skill', 'memory'].includes(read.kind) || isFixture(read)) continue
      const matches = ids.get(digest(read.session))?.filter((s: any) => (!read.tool || s.tool === read.tool) &&
        (!read.projectHash || s.project === read.projectHash) && (scope !== 'user' || read.projectHash))
      if (matches?.length === 1 && Date.parse(read.ts) <= now) matches[0].reads.push(read)
    }
  }
  const items: any[] = []
  for (const { first, assigned, evidence, ...item } of groups.values()) {
    const [name, version] = sourceId(item).split('@')
    const stats = { sessions: first.size, readSessions: 0, observedSessions: 0, failedSessions: 0, correctedSessions: 0, coExposedSessions: 0,
      postReadSessions: 0, postReadFlaggedSessions: 0 }
    for (const [key, at] of first) {
      const session = sessions.get(key)
      const replaced = [...session.versions].find(([id, ts]: any) => id.startsWith(name + '@') && ts > at)
      const until = replaced?.[1] ?? Infinity
      let firstRead = Infinity
      for (const read of session.reads) {
        if (item.scope || `${read.kind}:${read.name}` !== name || read.version !== version) continue
        const ts = Date.parse(read.ts)
        if (ts >= at && ts < until) firstRead = Math.min(firstRead, ts)
      }
      if (Number.isFinite(firstRead)) stats.readSessions++
      const later = session.events.filter((e: any) => Date.parse(e.ts) > at && Date.parse(e.ts) < until)
      const afterRead = later.filter((e: any) => Date.parse(e.ts) > firstRead)
      if (afterRead.length) stats.postReadSessions++
      if (afterRead.some((e: any) => e.signals.some((s: any) => s?.type === 'S1' || isExplicitCorrection(s)))) stats.postReadFlaggedSessions++
      if (later.length) stats.observedSessions++
      if (later.some((e: any) => e.signals.some((s: any) => s?.type === 'S1'))) stats.failedSessions++
      if (later.some((e: any) => e.signals.some(isExplicitCorrection))) stats.correctedSessions++
      if (session.versions.size > 1) stats.coExposedSessions++
    }
    const taskEvidence = [...evidence.values()].sort((a: any, b: any) => a.taskId.localeCompare(b.taskId))
    const count = (field: any) => taskEvidence.filter((row: any) => row[field] === true).length
    items.push({ ...item, ...stats, tasks: taskEvidence.length, readTasks: count('read'), observedTasks: count('observed'),
      failedTasks: count('failed'), correctedTasks: count('corrected'), postReadTasks: count('postRead'),
      postReadFlaggedTasks: count('postReadFlagged'), unattributedExposures: item.exposures - assigned, taskEvidence })
  }
  items.sort((a: any, b: any) => b.bytes - a.bytes || a.knowledgeId.localeCompare(b.knowledgeId))
  return { scope, window, items, fixedBytes, warnings: [...warnings], note: 'Exposure counts hook output. fixedBytes totals all headers. S1 and S2 follow exposure, postRead counts require a matching read first. Associations do not establish causality. Tokens are estimates.' }
}
