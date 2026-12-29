import { readUsage, readQueueSince } from './store.js'
import { isExplicitCorrection, projectOf } from './observations.js'
import { buildTasks, type EvidenceRows, type ExposureEvent, type QueueRow, type TaskGroup, type TaskRecord, type TaskRow } from './tasks.js'
import { findProjectRoot } from './scope.js'
import { isFixture } from './lifecycle.js'
import { sha256 } from './util.js'
import { exposureWindow, sessionKey, sourceId } from './exposure-key.js'
import type { UsageRecord } from './store-memory.js'

// 统计模块（曝光效果）保留原有导出面；共享的曝光键与日志原语在 exposure-key.mjs。
export { versionedId, projectDigest, exposureKey, appendExposure, exposureWindow, sessionHistory } from './exposure-key.js'

const day = 86400000
const digest = (value: string): string => sha256(value).slice(0, 24)

interface VersionWindow {
  id: string | null
  at: number
  count: number
}

interface TaskObservation {
  ts: number
  failed?: boolean
  knowledgeId?: string | null
  corrected?: boolean
}

interface TaskEvidenceDetail {
  taskId: string
  read: boolean | null
  observed: boolean | null
  failed: boolean | null
  corrected: boolean | null
  postRead: boolean | null
  postReadFlagged: boolean | null
  [key: string]: unknown
}

interface ExposureGroup {
  knowledgeId: string
  scope?: string
  exposures: number
  bytes: number
  estimatedTokens: number
  first: Map<string, number>
  assigned: number
  evidence: Map<string, TaskEvidenceDetail>
}

interface ExposureSession extends ExposureEvent {
  key: string
  versions: Map<string, number>
  events: TaskRow[]
  reads: UsageRecord[]
}

export interface ExposureResultItem {
  knowledgeId: string
  scope?: string
  exposures: number
  bytes: number
  estimatedTokens: number
  sessions: number
  readSessions: number
  observedSessions: number
  failedSessions: number
  correctedSessions: number
  coExposedSessions: number
  postReadSessions: number
  postReadFlaggedSessions: number
  tasks: number
  readTasks: number
  observedTasks: number
  failedTasks: number
  correctedTasks: number
  postReadTasks: number
  postReadFlaggedTasks: number
  unattributedExposures: number
  taskEvidence: TaskEvidenceDetail[]
  [key: string]: unknown
}

export interface ExposureReport {
  scope: string
  window: { days: number; start: string; end: string }
  items: ExposureResultItem[]
  fixedBytes: number
  warnings: string[]
  note: string
}

export interface BuildEffectsOptions {
  days?: number
  now?: number
  rows?: readonly QueueRow[]
}

// 同任务内，同来源的同名知识换版后关闭旧版区间。再次切回旧版时单独核对，再按任务去重。
function* versionWindows(exposures: readonly ExposureEvent[]): Generator<{ id: string; at: number; count: number; until: number }> {
  const windows = new Map<string, VersionWindow[]>()
  for (const event of exposures) for (const item of event.items) {
    const id = sourceId(item)
    const name = id.split('@')[0]
    const at = Date.parse(event.ts)
    if (!windows.has(name)) windows.set(name, [])
    const versions = windows.get(name)!
    const last = versions.at(-1)
    if (last?.at !== at) versions.push({ id, at, count: 1 })
    else if (last.id === id) last.count++
    else last.id = null
  }
  for (const versions of windows.values()) for (let i = 0; i < versions.length; i++) {
    const current = versions[i]
    if (!current.id) continue
    while (versions[i + 1]?.id === current.id) current.count += versions[++i].count
    yield { ...current, id: current.id as string, until: versions[i + 1]?.at ?? Infinity }
  }
}

function taskEffects(groups: Map<string, ExposureGroup>, task: TaskRecord, group: TaskGroup): void {
  if (!group.exposures) return
  const observations: TaskObservation[] = group.rows.map((row) => ({ ts: Date.parse(row.ts), failed: row.signals.some((s) => s?.type === 'S1') }))
  for (const row of group.claudeUsage ?? []) if (row.ts) observations.push({ ts: Date.parse(row.ts) })
  for (const event of group.correctionEvents!) observations.push(event)
  for (const { id, at, until, count } of versionWindows(group.exposures)) {
    const item = groups.get(id)!
    item.assigned += count
    const evidence = item.evidence
    if (!evidence.has(task.id)) evidence.set(task.id, { taskId: task.id, read: null, observed: null, failed: null,
      corrected: null, postRead: null, postReadFlagged: null })
    const detail = evidence.get(task.id)!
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

export function buildEffects(scope: string, cwd: string, { days = 30, now = Date.now(), rows }: BuildEffectsOptions = {}): ExposureReport {
  const warnings = new Set<string>()
  const start = now - days * day
  const window = { days, start: new Date(start).toISOString(), end: new Date(now).toISOString() }
  const groups = new Map<string, ExposureGroup>()
  let fixedBytes = 0
  const sessions = new Map<string, ExposureSession>()
  const ids = new Map<string, ExposureSession[]>()
  const history = exposureWindow(scope, cwd, start, now, warnings) as ExposureEvent[]
  for (const event of history) {
    const key = sessionKey(event)
    if (!sessions.has(key)) {
      const session: ExposureSession = { key, ...event, versions: new Map(), events: [], reads: [] }
      sessions.set(key, session)
      const matches = ids.get(event.session) ?? []
      matches.push(session)
      ids.set(event.session, matches)
    }
    fixedBytes += Number.isSafeInteger(event.headerBytes) && (event.headerBytes ?? 0) > 0 ? event.headerBytes! : 0
    for (const item of event.items) {
      const id = sourceId(item)
      const versions = sessions.get(key)!.versions
      versions.set(id, Math.min(versions.get(id) ?? Infinity, Date.parse(event.ts)))
      if (!groups.has(id)) groups.set(id, { knowledgeId: item.knowledgeId, ...(item.scope ? { scope: item.scope } : {}), exposures: 0, bytes: 0, estimatedTokens: 0, first: new Map(), assigned: 0, evidence: new Map() })
      const group = groups.get(id)!
      group.exposures++
      group.bytes += item.bytes
      group.estimatedTokens += item.estimatedTokens
      group.first.set(key, Math.min(group.first.get(key) ?? Infinity, Date.parse(event.ts)))
    }
  }
  if (history.length) {
    const project = scope === 'project' ? findProjectRoot(cwd) : null
    const records: readonly QueueRow[] = rows ?? readQueueSince(scope, start, { cwd, onError: () => warnings.add('Incomplete host queue.') }) as QueueRow[]
    for (const row of records) {
      const tool = row?.tool
      if (row?.source !== ((typeof tool === 'string' && ['opencode', 'deepseek-harness'].includes(tool)) ? 'plugin' : 'native-hook') || typeof row.session !== 'string' || isFixture(row) || !Array.isArray(row.signals)) continue
      const root = projectOf(row, project) ?? (!row.project && typeof row.cwd === 'string' ? row.cwd : null)
      if (!root || Date.parse(row.ts as string) > now) continue
      const key = sessionKey({ tool: row.tool, project: digest(root), session: digest(row.session) })
      sessions.get(key)?.events.push(row as TaskRow)
    }
    const reads = readUsage(scope, { cwd, onError: () => warnings.add('Incomplete read log.') })
    const report = buildTasks(scope, cwd, { days, now, rows: records, evidenceRows: { exposures: history, reads },
      onTask: (task, group) => taskEffects(groups, task, group) })
    for (const warning of report.warnings) warnings.add(warning)
    for (const read of reads) {
      if (read?.scope !== scope || typeof read.session !== 'string' || !['skill', 'memory'].includes(read.kind) || isFixture(read)) continue
      const matches = ids.get(digest(read.session as string))?.filter((s) => (!read.tool || s.tool === read.tool) &&
        (!read.projectHash || s.project === read.projectHash) && (scope !== 'user' || read.projectHash))
      if (matches?.length === 1 && Date.parse(read.ts) <= now) matches[0].reads.push(read)
    }
  }
  const items: ExposureResultItem[] = []
  for (const { first, assigned, evidence, ...item } of groups.values()) {
    const [name, version] = sourceId(item).split('@')
    const stats = { sessions: first.size, readSessions: 0, observedSessions: 0, failedSessions: 0, correctedSessions: 0, coExposedSessions: 0,
      postReadSessions: 0, postReadFlaggedSessions: 0 }
    for (const [key, at] of first) {
      const session = sessions.get(key)!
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
    const count = (field: keyof TaskEvidenceDetail) => taskEvidence.filter((row) => row[field] === true).length
    items.push({ ...item, ...stats, tasks: taskEvidence.length, readTasks: count('read'), observedTasks: count('observed'),
      failedTasks: count('failed'), correctedTasks: count('corrected'), postReadTasks: count('postRead'),
      postReadFlaggedTasks: count('postReadFlagged'), unattributedExposures: item.exposures - assigned, taskEvidence })
  }
  items.sort((a, b) => b.bytes - a.bytes || a.knowledgeId.localeCompare(b.knowledgeId))
  return { scope, window, items, fixedBytes, warnings: [...warnings], note: 'Exposure counts hook output. fixedBytes totals all headers. S1 and S2 follow exposure, postRead counts require a matching read first. Associations do not establish causality. Tokens are estimates.' }
}
