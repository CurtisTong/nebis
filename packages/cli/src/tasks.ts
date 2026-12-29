import fs from 'node:fs'
import { BUILTIN_ADAPTERS, KNOWN_EXTERNAL } from './adapters.js'
import { loadConfig } from './cli-core.js'
import { explicitTaskKey, taskKeyFromDigest, turnDigest } from './boundaries.js'
import { attachDecisions } from './decisions.js'
import { exposureWindow, versionedId } from './exposure-key.js'
import { isFixture } from './lifecycle.js'
import { isExplicitCorrection, origin, projectOf, type ObservationSignal } from './observations.js'
import { billingOf } from './record.js'
import { discoverProjectRoot } from './scope.js'
import { readQueueSince, readUsage } from './store.js'
import type { UsageRecord } from './store-memory.js'
import { readBoundaries, readTaskLog, taskDirectory, taskFile, validTool } from './task-log.js'
import { outcomes, summarize, wallDurationMs } from './task-summary.js'
import { sha256, shortSessionId } from './util.js'

export { summarize, wallDurationMs, reworkOf } from './task-summary.js'

/** Token counts a host reported on one row. */
export interface TokenCounts {
  in?: number
  out?: number
  [key: string]: unknown
}

/** Raw billing payload before `billingOf` validates it. */
export interface BillingInput {
  provider?: unknown
  model?: unknown
  input?: unknown
  cacheRead?: unknown
  cacheWrite?: unknown
  output?: unknown
  inputIncludesCache?: unknown
  requestId?: unknown
  [key: string]: unknown
}

/** The normalized bill `billingOf` returns when its shape check passes. */
export interface Billing {
  provider: string
  model: string
  input: number
  cacheRead: number
  cacheWrite: number
  output: number
}

/** One transcript usage/correction message from a host payload. */
export interface MessagePart {
  ts?: string | null
  task?: string | null
  turn?: string | null
  requestId?: string
  tokens?: TokenCounts | null
  billing?: BillingInput | null
  tool?: string
  source?: string
  usageKind?: string
  [key: string]: unknown
}

export interface ClaudeTranscript {
  usage?: MessagePart[] | null
  corrections?: MessagePart[] | null
  [key: string]: unknown
}

/** Any queue-like row a task lookup reads. Fields stay untrusted. */
export interface TaskLookupRow {
  ts?: unknown
  taskId?: unknown
  task_id?: unknown
  taskHash?: unknown
  turn?: unknown
  turn_id?: unknown
  turnId?: unknown
  kind?: unknown
  [key: string]: unknown
}

/** One retained queue row; signals are present once the row passed `origin`. */
export interface QueueRow extends TaskLookupRow {
  ts?: string
  tool?: string
  source?: string
  session?: string
  project?: string | null
  cwd?: string
  scope?: string | null
  outcome?: string
  kind?: string
  event?: string
  taskId?: string | null
  task_id?: string | null
  taskHash?: string | null
  turnId?: string | null
  turn_id?: string | null
  turn?: string | null
  accepted?: boolean
  humanMinutes?: number
  model?: string
  requestId?: string | null
  usageKind?: string
  tokens?: TokenCounts | null
  billing?: BillingInput | null
  claude?: ClaudeTranscript | null
  signals: ObservationSignal[]
}

/** A queue row validated for the window: its timestamp parses. */
export interface TaskRow extends QueueRow {
  ts: string
}

/** One task-boundary prompt row from the boundary log. */
export interface TaskBoundary extends TaskLookupRow {
  id: string
  ts: string
  startedAt: string
  tool: string
  type: string
  session: string
  project: string
  turn?: string | null
  correction?: boolean
}

/** One manual feedback row from the task log. */
export interface FeedbackRow {
  ts: string
  status: string
  source: string
  evidence: string
  minutes: number | null
  knowledgeId: string | null
  purpose?: string
  maintenanceMinutes?: number
  proofHash?: string
  [key: string]: unknown
}

/** A correction attributed to a knowledge version inside a task. */
export interface CorrectionEvent {
  ts: number
  knowledgeId: string | null
  corrected: true
}

/** One exposure item recorded by `recall`. */
export interface ExposureItem {
  knowledgeId: string
  bytes: number
  estimatedTokens: number
  scope?: string
}

/** One recall-exposure event from the stats log. */
export interface ExposureEvent extends TaskLookupRow {
  ts: string
  tool: string
  session: string
  project: string
  scope?: string
  taskId?: string | null
  headerBytes?: number
  items: ExposureItem[]
}

/** Recall-decision summary attached to a task group by `attachDecisions`. */
export interface RecallSummary {
  prompts: number
  known: number
  missing: number
  reasons: Record<string, number>
  skipped: Record<string, number>
}

/** One task group: rows, prompts, reads and exposures attributed to a task. */
export interface TaskGroup {
  project: string
  tool: string
  session: string
  source: string | null
  rows: TaskRow[]
  synced: QueueRow[]
  prompts: TaskBoundary[]
  exposed: boolean | null
  used: boolean | null
  skills: Set<string> | null
  knowledgeIds: Set<string>
  knowledgeSources: Record<string, string>
  readIds: Set<string>
  feedback?: FeedbackRow[]
  claudeUsage?: MessagePart[]
  claudeCorrections?: MessagePart[]
  unassignedTokens?: boolean
  unassignedCorrections?: boolean
  unassignedFailure?: boolean
  exposures?: ExposureEvent[]
  reads?: { id: string; ts: number }[]
  correctionEvents?: CorrectionEvent[]
  recall?: RecallSummary
  [key: string]: unknown
}

/** One task in the attribution report. */
export interface TaskRecord {
  id: string
  tool: string
  testResult: null
  type: string
  startedAt: string
  endedAt: string | null
  durationMs: number | null
  turns: number | null
  failed: boolean | null
  accepted: boolean | null
  firstPass: boolean | null
  corrections: number | null
  corrected: boolean | null
  lastCorrectionAt: string | null
  humanMinutes: number | null
  feedback: FeedbackRow[]
  tokens: number | null
  attribution: { tokens: string; corrections: string }
  exposed: boolean | null
  used: boolean | null
  recall: RecallSummary | null
  knowledgeSources: Record<string, string>
  purpose: string | null
  maintenanceMinutes: number | null
  knowledgeIds: string[]
  readIds: string[]
  adoptedIds: string[]
  outcome: string | null
  [key: string]: unknown
}

/** Tokens/corrections the transcript could not attribute to one task. */
export interface SessionUsage {
  id: string
  tool: string
  tokens: number | null
  corrections: number | null
  failed?: boolean
  reason: string
  [key: string]: unknown
}

/** One manual feedback entry attributed to a task in the reporting window. */
export interface PeriodFeedbackEntry extends FeedbackRow {
  taskId: string
  tool: string
  type: string
  startedAt: string
  historical: boolean
}

export interface PeriodFeedback {
  entries: PeriodFeedbackEntry[]
  summary: {
    events: number
    tasks: number
    historicalTasks: number
    accepted: number
    rejected: number
    corrected: number
  }
}

/** Exposure rows supplied by callers that already read them. */
export interface EvidenceRows {
  exposures?: readonly ExposureEvent[]
  reads?: readonly UsageRecord[]
}

export interface BuildTasksOptions {
  days?: number
  now?: number
  rows?: readonly QueueRow[]
  synced?: readonly QueueRow[]
  tool?: string
  model?: string
  feedbackModel?: string
  onTask?: (task: TaskRecord, group: TaskGroup) => void
  evidenceRows?: EvidenceRows | null
  onlyProject?: string
}

export interface TasksReport {
  scope: string
  window: { days: number; start: string; end: string }
  summary: ReturnType<typeof summarize>
  tools: Array<{ tool: string } & ReturnType<typeof summarize>>
  tasks: TaskRecord[]
  periodFeedback: PeriodFeedback
  sessionUsage: SessionUsage[]
  excluded: number
  warnings: string[]
  note: string
  [key: string]: unknown
}

interface WarningSink {
  add(message: string): unknown
}

interface TaskHost {
  project: string
  tool: string
  session: string
  legacy: string
  incomplete: boolean
  timeline: TaskBoundary[]
  tasks: Map<string, TaskBoundary>
  turns: Map<string, TaskBoundary>
  snapshots?: QueueRow[]
}

interface LatestRow {
  ts?: unknown
  accepted?: unknown
  humanMinutes?: unknown
  purpose?: unknown
  maintenanceMinutes?: unknown
  outcome?: unknown
  model?: unknown
  billing?: unknown
  [key: string]: unknown
}

interface TaskStartInput {
  tool?: string
  prompts?: readonly TaskBoundary[]
}

interface ReportedRow {
  ts?: unknown
  tool?: unknown
  source?: unknown
  requestId?: unknown
  usageKind?: unknown
  tokens?: TokenCounts | null
  billing?: BillingInput | null
  [key: string]: unknown
}

interface HistoryEntry {
  tool: string
  source: string | null
  startedAt: number
  models: Set<string>
  prompts?: TaskBoundary[]
  rows?: TaskRow[]
  synced?: QueueRow[]
  claudeUsage?: MessagePart[]
}

const knownTools = new Set<string>([...BUILTIN_ADAPTERS, ...KNOWN_EXTERNAL].map(({ id }: { id: string }) => id))
const digest = (value: string): string => sha256(value).slice(0, 24)
const key = (project: string, tool: string, session: string): string => JSON.stringify([project, tool, session])
const displayTool = (tool: string): string => knownTools.has(tool) ? tool : `custom-${digest(tool)}`
const hostSource = (tool: string): string => ['opencode', 'deepseek-harness'].includes(tool) ? 'plugin' : 'native-hook'
const time = (row: { ts?: unknown } | null | undefined): number => typeof row?.ts === 'string' ? Date.parse(row.ts) : NaN
const minutes = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= Number.MAX_SAFE_INTEGER

// 同一时间收到相互矛盾的终态或验收时，不能靠文件顺序决定结果。
function latest<R>(
  rows: readonly LatestRow[],
  field: string,
  valid: (value: unknown) => value is R,
  fallback: R | null = null,
): R | null {
  let at = -Infinity
  let value: R | null = fallback
  for (const row of rows) {
    const candidate = row[field]
    if (!valid(candidate)) continue
    const ts = time(row)
    if (ts > at) {
      at = ts
      value = candidate
    } else if (ts === at && value !== candidate) value = fallback
  }
  return value
}

function reportedTokens(rows: readonly ReportedRow[], warnings: WarningSink): number | null {
  const requests = new Map<string | symbol, { count: number; signature: string }>()
  let snapshot: number | null = null
  function ambiguous() {
    warnings.add('Conflicting or overlapping token measurements were excluded.')
    return null
  }
  for (const row of rows) {
    const bill = billingOf(row.billing) as Billing | null
    const { in: input, out: output } = row.tokens ?? {}
    let count: number
    if (bill) count = bill.input + bill.cacheRead + bill.cacheWrite + bill.output
    else if (isCount(input) && isCount(output) && input + output > 0) {
      count = input + output
    } else continue
    const id = row.requestId ?? row.billing?.requestId
    if (id != null && (typeof id !== 'string' || !id.trim())) return ambiguous()
    // 同毫秒可有多轮。新插件显式标记逐轮增量，旧版 OpenCode 账单仍按时间去重。
    const legacyTurn = bill && row.tool === 'opencode' && row.source === 'plugin'
    if (id == null && row.usageKind !== 'turn' && !legacyTurn) {
      snapshot = Math.max(snapshot ?? 0, count)
      continue
    }
    const request = id != null ? `request:${String(id)}` : row.usageKind === 'turn' ? Symbol() : `turn:${time(row)}`
    const signature = JSON.stringify(bill ?? [input, output])
    const existing = requests.get(request)
    if (existing && existing.signature !== signature) return ambiguous()
    requests.set(request, { count, signature })
  }
  if (snapshot !== null && requests.size) return ambiguous()
  const total = requests.size ? [...requests.values()].reduce((sum, item) => sum + item.count, 0) : snapshot
  return total === null || Number.isSafeInteger(total) ? total : ambiguous()
}

const isCount = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0

function linkedTask(host: TaskHost, row: TaskLookupRow): TaskBoundary | undefined {
  const task = row.taskId ?? row.task_id
  const turn = row.turnId ?? row.turn_id
  if (row.taskHash != null) return host.tasks.get(taskKeyFromDigest(host, row.taskHash) as string)
  if (task != null) return host.tasks.get(task as string) ?? host.tasks.get(explicitTaskKey(host, task) as string)
  return host.turns.get((turn == null ? row.turn : turnDigest(turn)) as string)
}

// 同一会话可多次切回早先的任务。显式关联优先，其余记录落在最近一次提示的时间区间内。
function taskAt(host: TaskHost, row: TaskLookupRow): string | null {
  if (row.taskId === null) return null
  const ts = time(row)
  // 损坏的日志缺少可用边界时，不得将整个会话合并为一项旧任务。
  if (host.incomplete && !host.timeline.length) return null
  // DSH 中途开启召回时，首个提示之前的交付仍按原任务或轮次独立归属。
  if (host.tool === 'deepseek-harness' && (!host.timeline.length || ts < time(host.timeline[0]))) {
    if (row.taskHash != null) return taskKeyFromDigest(host, row.taskHash)
    if (row.task_id != null || row.taskId != null) return explicitTaskKey(host, row.task_id ?? row.taskId)
    const turn = (row.turn ?? turnDigest(row.turn_id ?? row.turnId)) as string | null | undefined
    if (turn != null) return typeof turn === 'string' && /^[a-f0-9]{24}$/.test(turn) ? digest(JSON.stringify([host.legacy, 'turn', turn])) : null
  }
  if (!host.timeline.length) return host.legacy
  if (host.incomplete && !(ts >= time(host.timeline[0]))) return null
  const linked = linkedTask(host, row)
  if (linked) return time(linked) <= ts ? linked.id : null
  // 截断后末段的结束时间未知，只有两条完整边界之间的事件才能按时间归属。
  if (host.incomplete && ts >= time(host.timeline.at(-1))) return null
  // 明确指向未知任务的记录不能借时间落到另一项任务上。同步用量的轮次可独立于提示轮次。
  if (row.taskId != null || row.task_id != null || row.taskHash != null) return null
  if (row.kind && (row.turn != null || row.turnId != null || row.turn_id != null)) return null
  const index = host.timeline.findLastIndex((item) => time(item) <= ts)
  if (index < 0) return host.legacy
  const last = host.timeline[index]
  for (let i = index - 1; i >= 0 && last.ts === host.timeline[i].ts; i--) {
    if (last.id !== host.timeline[i].id) return null
  }
  return last.id
}

function sessionSnapshot(host: TaskHost, row: QueueRow): boolean {
  // 截断后即使只剩一项已知任务，也不能把整份转录的累计值归给它。
  if (!host || host.tasks.size < (host.incomplete ? 1 : 2) || row.source !== 'native-hook') return false
  // Codex 的 SessionEnd 读取整份转录，附带的末轮 ID 也不能定位累计用量和失败。
  if (row.tool === 'codex') return row.event === 'SessionEnd' || (!row.event && !row.requestId && !row.billing)
  if (row.tool !== 'claude-code') return false
  if (row.event === 'SessionEnd' || row.claude) return true
  // 早期记录未写事件名，只有带会话计数且没有直接关联的记录才视作快照。
  if (row.event || linkedTask(host, row)) return false
  return Boolean(row.billing || row.tokens?.in || row.tokens?.out || row.signals.some(isExplicitCorrection))
}

// Claude 的结束事件覆盖完整会话。消息时间、显式任务或轮次才可将分项归回某个任务。
function messageTask(host: TaskHost, part: MessagePart | null | undefined, end: number): string | null {
  if (!part || typeof part !== 'object') return null
  const ts = time(part)
  if (part.ts != null && !(ts <= end)) return null
  const task = (part.task && host.tasks.get(taskKeyFromDigest(host, part.task) as string)) as TaskBoundary | undefined
  const turn = (part.turn && host.turns.get(part.turn as string)) as TaskBoundary | undefined
  if (part.task && !task || part.turn && !turn || task && turn && task.id !== turn.id) return null
  const linked = task ?? turn
  if (linked) return time(linked) <= (part.ts == null ? end : ts) ? linked.id : null
  const id = taskAt(host, part)
  return host.tasks.has(id as string) ? id : null
}

// 同模型逐项核对缓存和普通计数。多模型没有合并账单，只能核对未含缓存的原始输入、输出。
function consistentUsage(row: QueueRow, parts: unknown): boolean {
  if (!Array.isArray(parts) || !parts.length || parts.some((p: MessagePart) => typeof p?.requestId !== 'string' || !p.requestId.trim()) ||
      new Set(parts.map((p: MessagePart) => p.requestId)).size !== parts.length) return false
  const bill = billingOf(row.billing) as Billing | null
  if (!bill) {
    return (['in', 'out'] as const).every((k) => parts.every((p: MessagePart) => isCount(p.tokens?.[k])) &&
      parts.reduce((sum: number, p: MessagePart) => sum + (p.tokens![k] as number), 0) === row.tokens?.[k])
  }
  const bills = parts.map((p: MessagePart) => billingOf(p.billing) as Billing | null)
  return bills.every((p) => p !== null && p.model === bill.model && p.provider === bill.provider) &&
    (['input', 'cacheRead', 'cacheWrite', 'output'] as const).every((k) => bills.reduce((sum, p) => sum + (p as Billing)[k], 0) === bill[k])
}

function distributeSession(host: TaskHost, groups: Map<string, TaskGroup>, start: number, warnings: WarningSink): SessionUsage | null {
  const rows = host.snapshots!
  const targets = [...host.tasks.keys()].map((id) => groups.get(id)!)
  const prompts = host.timeline.filter((p) => p.correction).length
  const failed = host.tool === 'codex' && rows.some((row) => row.signals.some((s) => s?.type === 'S1'))
  let corrections = 0
  let matched = new Map<string, MessagePart[]>()
  const requests = new Map<string | symbol, { part: MessagePart; id: string | null }>()
  let unresolved = false
  let sessionTokens: number | null = null
  for (const row of rows) {
    // 顶层验收只有显式关联时才归入任务，不能沿用整份转录的计费或信号。
    const linked = linkedTask(host, row)
    if (linked && time(linked) <= time(row) && (typeof row.accepted === 'boolean' || minutes(row.humanMinutes))) {
      const { ts, accepted, humanMinutes } = row
      groups.get(linked.id)!.rows.push({ ts: ts as string, accepted, humanMinutes, signals: [] })
    }
    const count = row.signals.reduce((n, s) => isExplicitCorrection(s) ? Math.max(n, s.categories!.explicit as number) : n, 0)
    if (count > corrections) {
      corrections = count
      matched = new Map()
      const parts = row.claude?.corrections
      if (Array.isArray(parts) && parts.length === count) for (const part of parts) {
        const id = messageTask(host, part, time(row))
        if (!id) continue
        if (!matched.has(id)) matched.set(id, [])
        matched.get(id)!.push(part)
      }
    }
    const total = reportedTokens([row], warnings)
    if (total === null) continue
    const usage = row.claude?.usage
    const consistent = consistentUsage(row, usage)
    const measured = consistent ? reportedTokens(usage as MessagePart[], warnings) : null
    sessionTokens = Math.max(sessionTokens ?? 0, measured ?? total)
    if (measured === null) {
      unresolved = true
      continue
    }
    for (const part of usage as MessagePart[]) {
      const id = messageTask(host, part, time(row))
      const prior = requests.get(part.requestId as string)
      if (!id || (prior && (prior.id !== id || reportedTokens([prior.part, part], warnings) === null))) unresolved = true
      requests.set(part.requestId as string, { part, id })
    }
  }
  // 提示已覆盖全量纠正时，不能再用可能有时钟偏差的转录把它记到别的任务。
  let located = prompts
  if (corrections > prompts) {
    for (const [id, parts] of matched) {
      const group = groups.get(id)!
      located += Math.max(0, parts.length - group.prompts.filter((p) => p.correction).length)
    }
    if (located <= corrections) {
      for (const [id, parts] of matched) groups.get(id)!.claudeCorrections = parts
    } else located = prompts
  }
  for (const group of targets) {
    group.claudeUsage = []
    group.unassignedTokens = unresolved
    group.unassignedCorrections = located < corrections
    group.unassignedFailure = failed
  }
  if (!unresolved) for (const { id, part } of requests.values()) {
    if (part.ts === null || time(part) >= start) groups.get(id as string)!.claudeUsage!.push(part)
  }
  if (!unresolved && located >= corrections && !failed) return null
  return { id: host.legacy, tool: host.tool, tokens: unresolved ? sessionTokens : null,
    corrections: located < corrections ? corrections : null, ...(failed && { failed }), reason: 'insufficient-message-evidence' }
}

function evidence(
  scope: string,
  cwd: string,
  project: string | null,
  start: number,
  now: number,
  hosts: Map<string, TaskHost>,
  groups: Map<string, TaskGroup>,
  warnings: WarningSink,
  evidenceRows: EvidenceRows | null | undefined,
): void {
  const bySession = new Map<string, TaskHost[]>()
  for (const host of hosts.values()) {
    if (!bySession.has(host.session)) bySession.set(host.session, [])
    bySession.get(host.session)!.push(host)
  }
  for (const event of evidenceRows?.exposures ?? (exposureWindow(scope, cwd, start, now, warnings) as ExposureEvent[])) {
    if (isFixture(event) || (event.scope != null && event.scope !== scope)) continue
    const host = hosts.get(key(event.project, event.tool, event.session))
    const group = host && groups.get(taskAt(host, event) as string)
    if (!group || group.source !== hostSource(event.tool) || !event.items.length) continue
    group.exposed = true
    if (!group.prompts.length) continue
    if (evidenceRows) (group.exposures ??= []).push(event)
    for (const item of event.items) {
      group.knowledgeIds.add(item.knowledgeId)
      group.knowledgeSources[item.knowledgeId] = item.scope ?? scope
    }
  }
  // 老版 usage 可能没有工具名。必须先排除歧义，再应用报表筛选条件。
  for (const read of evidenceRows?.reads ?? readUsage(scope, { cwd, onError: () => warnings.add('Incomplete usage history.') })) {
    const ts = time(read)
    if (!(ts >= start && ts <= now) || isFixture(read) || read.scope !== scope || !['skill', 'memory'].includes(read.kind) ||
        typeof read.name !== 'string' || !read.name.trim() || typeof read.session !== 'string' ||
        (scope === 'user' && !read.projectHash)) continue
    if (read.project != null) {
      const root = projectOf(read, project)
      if (!root || (read.projectHash && digest(root) !== read.projectHash)) continue
    }
    const matches = bySession.get(digest(shortSessionId(read.session)))?.filter((host) =>
      (read.tool == null || read.tool === host.tool) && (read.projectHash == null || read.projectHash === host.project))
      .map((host) => groups.get(taskAt(host, read) as string))
      .filter((group): group is TaskGroup => group !== undefined && (read.source == null || read.source === group.source))
    if (matches?.length === 1) {
      const group = matches[0]
      group.used = true
      if (read.kind === 'skill') group.skills?.add(read.name)
      const id = `${read.kind}:${read.name}@${read.version}`
      if (group.prompts.length && versionedId.test(id)) {
        group.readIds.add(id)
        if (evidenceRows) (group.reads ??= []).push({ id, ts })
      }
    } else if (matches && matches.length > 1) warnings.add('Skipped reads with ambiguous host sessions.')
  }
}

export function validFeedback(row: FeedbackRow | null | undefined): boolean {
  return row?.source === 'manual' && ['accepted', 'rejected', 'corrected'].includes(row.status) &&
    ['user', 'test', 'ci', 'commit'].includes(row.evidence) && (row.minutes === null || minutes(row.minutes)) &&
    (row.knowledgeId === null || (typeof row.knowledgeId === 'string' && versionedId.test(row.knowledgeId))) &&
    (row.purpose === undefined || ['delivery', 'maintenance', 'experiment'].includes(row.purpose)) &&
    (row.maintenanceMinutes === undefined || minutes(row.maintenanceMinutes)) &&
    (row.proofHash === undefined || (typeof row.proofHash === 'string' && /^[a-f0-9]{64}$/.test(row.proofHash) &&
      row.knowledgeId !== null && row.evidence !== 'user'))
}

function manualFeedback(dir: string, id: string, now: number, warnings: WarningSink): FeedbackRow[] {
  try {
    const rows = readTaskLog(taskFile(dir, id)) as FeedbackRow[]
    if (rows.every((row) => validFeedback(row) && Number.isFinite(time(row)) && new Date(time(row)).toISOString() === row.ts &&
        Object.keys(row).every((key) => ['ts', 'status', 'source', 'evidence', 'minutes', 'knowledgeId', 'purpose', 'maintenanceMinutes', 'proofHash'].includes(key)))) {
      return rows.filter((row) => time(row) <= now).sort((a, b) => time(a) - time(b))
    }
  } catch { /* 损坏的证据不参与验收。 */ }
  warnings.add('Incomplete manual feedback.')
  return []
}

export { quality as taskQuality }

function quality(group: TaskGroup, feedback: FeedbackRow[], correctionEvents: CorrectionEvent[] | undefined) {
  const events: LatestRow[] = [...group.rows, ...feedback.map(({ ts, status, minutes }) => ({
    ts, accepted: status === 'corrected' ? null : status === 'accepted', humanMinutes: minutes,
  }))]
  const verdict = (value: unknown): value is boolean => typeof value === 'boolean'
  const reviews = feedback.filter((row) => row.status === 'corrected')
  const prompts = group.prompts.filter((row) => row.correction)
  const startedAt = group.prompts.length ? Date.parse(group.prompts[0].startedAt) : -Infinity
  let lastCorrection = -Infinity
  function recordCorrection(ts: number, knowledgeId: string | null = null) {
    lastCorrection = Math.max(lastCorrection, ts)
    correctionEvents?.push({ ts, knowledgeId, corrected: true })
  }
  for (const row of reviews) recordCorrection(time(row), row.knowledgeId)
  // 同轮提示和逐轮信号只认一次纠正。重送的入队时间不能撤销之后的复验。
  const byTurn = new Map<string, number>()
  for (const row of prompts) {
    if (row.turn) byTurn.set(row.turn, time(row))
    else recordCorrection(time(row))
  }
  // 提示、转录累计快照、手工报告可能描述同一次纠正，只计有证据的下界。
  let corrections: number | null = Math.max(prompts.length, reviews.length, group.claudeCorrections?.length ?? 0)
  // 只采用原消息时间。重复的 Stop 或 SessionEnd 不能用快照时间撤销复验。
  function considerMessages(parts: MessagePart[] | null | undefined, end: number) {
    if (!Array.isArray(parts) || parts.length <= prompts.length) return
    for (const part of parts) {
      const at = time(part)
      if (at <= end && at >= startedAt) recordCorrection(at)
    }
  }
  considerMessages(group.claudeCorrections, Infinity)
  for (const row of group.rows) {
    for (const signal of row.signals) if (isExplicitCorrection(signal)) {
      corrections = Math.max(corrections ?? 0, signal.categories!.explicit as number)
      if (row.claude?.corrections?.length === signal.categories!.explicit) considerMessages(row.claude!.corrections, time(row))
      // 已有提示纠正后仍可能出现新一轮纠正。逐轮信号不依赖宿主是否同时上报用量。
      const direct = row.event === 'UserPromptSubmit' || (!row.event && (row.usageKind === 'turn' ||
        (row.tool === 'deepseek-harness' && row.source === 'plugin') ||
        (row.tool === 'zcode' && row.source === 'native-hook' && row.outcome === 'partial')))
      if (!direct) continue
      const turn = row.turn ?? turnDigest(row.turnId ?? row.turn_id)
      if (turn) byTurn.set(turn, Math.min(byTurn.get(turn) ?? Infinity, time(row)))
      else recordCorrection(time(row))
    }
  }
  for (const ts of byTurn.values()) recordCorrection(ts)
  corrections = Math.max(corrections ?? 0, byTurn.size)
  const accepted = latest(events.filter((row) => time(row) > lastCorrection), 'accepted', verdict)
  const first = events.reduce((at, row) => verdict(row.accepted) ? Math.min(at, time(row)) : at, Infinity)
  if (!corrections && group.unassignedCorrections) corrections = null
  const initial = latest(events.filter((row) => time(row) === first), 'accepted', verdict)
  const firstPass = corrections || initial === false ? false : corrections === null ? null : initial
  return { accepted, firstPass, corrections, corrected: corrections === null ? null : corrections > 0,
    lastCorrectionAt: Number.isFinite(lastCorrection) ? new Date(lastCorrection).toISOString() : null,
    humanMinutes: latest(events, 'humanMinutes', minutes), feedback }
}

// DSH 同一任务可能先有独立交付，稍后才首次记录提示，早期验收仍有效。
function taskStart(group: TaskStartInput, events: readonly LatestRow[], previous: number = Infinity): string {
  const prompt = group.prompts?.[0]?.startedAt
  if (prompt && group.tool !== 'deepseek-harness') return prompt
  const first = events.reduce((at, row) => Math.min(at, time(row)), previous)
  return new Date(Math.min(first, prompt ? Date.parse(prompt) : Infinity)).toISOString()
}

// 补录验收按反馈时间入窗。旧会话可能只有队列或同步记录，只读取它的身份，不并入用量。
function feedbackWindow(
  scope: string,
  cwd: string,
  dir: string | null,
  groups: Map<string, TaskGroup>,
  { start, now, tool, model, project, records, synced, hostFor, warnings }: {
    start: number
    now: number
    tool?: string
    model?: string
    project: string | null
    records: readonly QueueRow[]
    synced: readonly QueueRow[]
    hostFor: (project: string, tool: string, session: string) => TaskHost
    warnings: WarningSink
  },
): PeriodFeedback {
  const entries: PeriodFeedbackEntry[] = []
  const pending = new Map<string, FeedbackRow[]>()
  const history = new Map<string, HistoryEntry>()
  try {
    if (dir && fs.existsSync(dir)) for (const name of fs.readdirSync(dir)) {
      if (!/^[a-f0-9]{24}\.jsonl$/.test(name)) continue
      const id = name.slice(0, -6)
      const historyRows = manualFeedback(dir, id, now, warnings)
      const group = groups.get(id)
      if (group) group.feedback = historyRows
      const feedback = historyRows.filter((row) => time(row) >= start)
      if (feedback.length) pending.set(id, feedback)
    }
  } catch { warnings.add('Incomplete manual feedback.') }
  const retention = loadConfig(cwd).QUEUE_RETENTION_DAYS
  const since = now - Number(retention) * 86400000
  if (since < start && [...pending.keys()].some((id) => !groups.has(id) || model)) {
    function remember(row: QueueRow, root: string, session: string, source: string) {
      const host = hostFor(root, row.tool as string, session)
      function rememberTask(id: string | null, name: string | undefined) {
        if (!pending.has(id as string)) return
        if (!history.has(id as string)) history.set(id as string, { tool: row.tool as string, source, startedAt: time(row), models: new Set() })
        const task = history.get(id as string)!
        if (task.source !== source && source !== 'sync') task.source = null
        task.startedAt = Math.min(task.startedAt, time(row))
        if (name) task.models.add(name)
      }
      if (sessionSnapshot(host, row)) {
        const parts = row.claude?.usage
        if (consistentUsage(row, parts)) for (const part of parts as MessagePart[]) {
          rememberTask(messageTask(host, part, time(row)), billingOf(part.billing)?.model)
        }
      } else {
        rememberTask(taskAt(host, row), source === 'sync' ? row.model : billingOf(row.billing)?.model)
      }
    }
    const onError = () => warnings.add('Incomplete host queue.')
    try {
      for (const row of [...records, ...(readQueueSince(scope, since, { cwd, onError }) as QueueRow[])]) {
        if (!(time(row) >= since && time(row) < start) || !origin(row, project) || isFixture(row) || (row.session as string).startsWith('anon-') ||
            !validTool(row.tool) || (row.scope != null && row.scope !== scope)) continue
        remember(row, digest(projectOf(row, project) as string), digest(shortSessionId(row.session)), row.source as string)
      }
    } catch { onError() }
  }
  for (const [taskId, feedback] of pending) {
    const previous = history.get(taskId)
    const group = groups.get(taskId) ?? previous
    if (!group?.source || (tool && group.tool !== tool)) continue
    const prompt = group.prompts?.[0]
    const events: LatestRow[] = [...(group.rows ?? []), ...(group.synced ?? []), ...(group.claudeUsage ?? [])]
    if (model) {
      const models = new Set<string>(previous?.models)
      for (const event of events) {
        const name = event.model ?? billingOf(event.billing)?.model
        if (name) models.add(name as string)
      }
      if (models.size !== 1 || !models.has(model)) continue
    }
    const startedAt = taskStart(group, events, previous?.startedAt)
    const historical = !events.length && (!prompt || time(group.prompts!.at(-1)) < start)
    for (const row of feedback) if (time(row) >= Date.parse(startedAt)) {
      entries.push({ taskId, tool: displayTool(group.tool), type: prompt?.type ?? 'default', startedAt, historical, ...row })
    }
  }
  entries.sort((a, b) => a.ts.localeCompare(b.ts) || a.taskId.localeCompare(b.taskId))
  const unique = (rows: PeriodFeedbackEntry[]): number => new Set(rows.map((r) => r.taskId)).size
  const count = (status: string): number => entries.filter((r) => r.status === status).length
  return { entries, summary: { events: entries.length, tasks: unique(entries), historicalTasks: unique(entries.filter((r) => r.historical)),
    accepted: count('accepted'), rejected: count('rejected'), corrected: count('corrected') } }
}

export function buildTasks(scope: string, cwd: string, { days = 7, now = Date.now(), rows, synced = [], tool, model, feedbackModel = model, onTask, evidenceRows, onlyProject }: BuildTasksOptions = {}): TasksReport {
  const start = now - days * 86400000
  const window = { days, start: new Date(start).toISOString(), end: new Date(now).toISOString() }
  const warnings = new Set<string>()
  const project = scope === 'project' ? discoverProjectRoot(cwd) : null
  const onError = () => warnings.add('Incomplete host queue.')
  let records = rows
  try { records ??= readQueueSince(scope, start, { cwd, onError }) as QueueRow[] } catch { onError() }
  const hosts = new Map<string, TaskHost>()
  const groups = new Map<string, TaskGroup>()
  const boundaries = readBoundaries(scope, cwd, now) as { rows: TaskBoundary[]; warnings: string[]; incomplete: Set<string> }
  function hostFor(project: string, tool: string, session: string): TaskHost {
    const identifier = key(project, tool, session)
    if (!hosts.has(identifier)) {
      const legacy = digest(identifier)
      hosts.set(identifier, { project, tool, session, legacy, incomplete: boundaries.incomplete.has(legacy),
        timeline: [], tasks: new Map(), turns: new Map() })
    }
    return hosts.get(identifier)!
  }
  function groupFor(host: TaskHost, id: string, source: string | null): TaskGroup {
    if (!groups.has(id)) {
      const { project, tool, session } = host
      groups.set(id, { project, tool, session, source, rows: [], synced: [], prompts: [], exposed: null, used: null,
        skills: onTask ? new Set() : null, knowledgeIds: new Set(), knowledgeSources: {}, readIds: new Set() })
    }
    const group = groups.get(id)!
    if (group.source !== source || group.session !== host.session || group.project !== host.project || group.tool !== host.tool) group.source = null
    return group
  }
  for (const warning of boundaries.warnings) warnings.add(warning)
  // 用户库验收只归并目标项目。先校验日志，损坏的历史仍阻止写入。
  for (const row of boundaries.rows) {
    if (onlyProject && row.project !== onlyProject) continue
    const host = hostFor(row.project, row.tool, row.session)
    host.timeline.push(row)
    if (!host.tasks.has(row.id)) host.tasks.set(row.id, row)
    if (row.turn) host.turns.set(row.turn, row)
    groupFor(host, row.id, hostSource(row.tool)).prompts.push(row)
  }
  let excluded = 0
  for (const row of records ?? []) {
    const ts = time(row)
    if (ts < start) continue
    if (!(ts <= now) || !origin(row, project) || isFixture(row) || (row.session as string).startsWith('anon-') ||
        !validTool(row.tool) || (row.scope != null && row.scope !== scope)) {
      excluded++
      continue
    }
    const root = digest(projectOf(row, project) as string)
    if (onlyProject && root !== onlyProject) continue
    const host = hostFor(root, row.tool, digest(shortSessionId(row.session)))
    if (sessionSnapshot(host, row)) {
      host.snapshots ??= []
      host.snapshots.push(row)
      continue
    }
    const id = taskAt(host, row)
    if (!id) {
      warnings.add('Skipped ambiguous task events.')
      excluded++
      continue
    }
    groupFor(host, id, row.source as string | null).rows.push(row as TaskRow)
  }
  const projectHash = project && digest(project)
  for (const row of synced) {
    const ts = time(row)
    if (!(ts >= start && ts <= now) || !projectHash || row.project !== projectHash || row.tool !== 'zcode' ||
        typeof row.session !== 'string' || !/^[a-f0-9]{24}$/.test(row.session) || isFixture(row)) continue
    const host = hostFor(row.project as string, 'zcode', row.session)
    const id = taskAt(host, row)
    if (!id) {
      warnings.add('Skipped ambiguous task events.')
      excluded++
      continue
    }
    const group = groups.get(id) ?? groupFor(host, id, 'sync')
    group.synced.push(row)
  }
  const sessionUsage: SessionUsage[] = []
  for (const host of hosts.values()) {
    if (!host.snapshots || (tool && host.tool !== tool)) continue
    const usage = distributeSession(host, groups, start, warnings)
    if (usage && (!feedbackModel || host.snapshots.every((row) => billingOf(row.billing)?.model === feedbackModel))) sessionUsage.push(usage)
  }
  sessionUsage.sort((a, b) => a.id.localeCompare(b.id))
  let dir: string | null = null
  try { dir = taskDirectory(scope, cwd, 'feedback') } catch { warnings.add('Incomplete manual feedback.') }
  const periodFeedback = feedbackWindow(scope, cwd, dir, groups, { start, now, tool, model: feedbackModel, project,
    records: records ?? [], synced, hostFor, warnings })
  for (const [id, group] of groups) {
    if (!group.rows.length && !group.synced.length && !group.claudeUsage?.length && time(group.prompts.at(-1)) < start) groups.delete(id)
  }
  if (groups.size) evidence(scope, cwd, project, start, now, hosts, groups, warnings, evidenceRows)
  attachDecisions(scope, cwd, groups, start, now, warnings)
  const tasks: TaskRecord[] = []
  for (const [id, group] of groups) {
    if (tool && group.tool !== tool) continue
    if (!group.source) {
      warnings.add('Skipped tasks with conflicting host sources.')
      excluded += group.rows.length
      continue
    }
    const events = group.rows
    const measurements = group.claudeUsage ? [...events, ...group.claudeUsage] : events
    if (model) {
      const models = new Set<string>(measurements.map((row) => billingOf(row.billing)?.model).filter((name): name is string => Boolean(name)))
      if (!models.has(model)) continue
      if (models.size > 1) {
        warnings.add('Excluded multi-model tasks from the model filter.')
        excluded += events.length
        continue
      }
    }
    const prompt = group.prompts[0]
    const runtimeEvents = [...group.prompts, ...events, ...group.synced, ...(group.claudeUsage ?? [])]
    const startedAt = taskStart(group, [...events, ...group.synced])
    const startMs = Date.parse(startedAt)
    const runtimeStamps = runtimeEvents.map((row) => time(row)).filter((ts) => Number.isFinite(ts) && ts >= startMs)
    const endedAt = runtimeStamps.length >= 2 ? new Date(Math.max(...runtimeStamps)).toISOString() : null
    const durationMs = wallDurationMs({ startedAt, endedAt })
    const feedback = (group.feedback ?? []).filter((row) => time(row) >= startMs)
    const tokens = group.unassignedTokens ? null : reportedTokens(measurements, warnings)
    if (group.exposures) group.correctionEvents = []
    const verdict = quality(group, feedback, group.correctionEvents)
    tasks.push({
      id, tool: displayTool(group.tool), testResult: null,
      type: prompt?.type ?? 'default', startedAt, endedAt, durationMs, turns: group.prompts.length || null,
      failed: events.some((row) => row.signals.some((signal) => signal?.type === 'S1')) || (group.unassignedFailure ? null : false),
      ...verdict, tokens,
      attribution: { tokens: group.unassignedTokens ? 'session' : tokens === null ? 'unknown' : 'task',
        corrections: verdict.corrected === null ? 'session' : 'task' },
      exposed: group.exposed, used: group.used, recall: group.recall ?? null, knowledgeSources: group.knowledgeSources,
      purpose: latest(feedback, 'purpose', (v): v is string => typeof v === 'string', 'delivery'),
      maintenanceMinutes: latest(feedback, 'maintenanceMinutes', minutes),
      knowledgeIds: [...group.knowledgeIds].sort(), readIds: [...group.readIds].sort(),
      adoptedIds: [...new Set(feedback.filter((row) => row.proofHash &&
        (group.knowledgeIds.has(row.knowledgeId as string) || group.readIds.has(row.knowledgeId as string))).map((row) => row.knowledgeId as string))].sort(),
      outcome: latest(events, 'outcome', (value): value is string => typeof value === 'string' && outcomes.includes(value), 'unknown'),
    })
    onTask?.(tasks.at(-1)!, group)
  }
  tasks.sort((a, b) => a.id.localeCompare(b.id))
  const tools = [...new Set(tasks.map((task) => task.tool))].sort().map((name) => ({
    tool: name, ...summarize(tasks.filter((task) => task.tool === name)),
  }))
  const note = 'Prompts separate tasks within a host session. Legacy sessions have unknown turns. First pass uses the first explicit verdict and excludes corrected work. Exposure, reading and manual claims do not establish adoption. Execution success does not imply acceptance. Latest explicit acceptance and human minutes are independent. Tokens include cache when reported. Requests count once. Unidentified snapshots use the maximum. Explicit per-turn usage and legacy OpenCode bills accumulate. Missing measurements are unknown.'
  return { scope, window, summary: summarize(tasks), tools, tasks, periodFeedback, sessionUsage, excluded, warnings: [...warnings].sort(), note }
}
