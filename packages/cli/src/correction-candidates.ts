import { isDeepStrictEqual } from 'node:util'
import { BUILTIN_ADAPTERS, KNOWN_EXTERNAL, allAdapters, observationSource } from './adapters.js'
import { KERNEL_ROOT, loadConfig } from './cli-core.js'
import { isTemporaryCorrection } from './hook.js'
import { isFixture } from './lifecycle.js'
import { fingerprintsFor, origin, projectOf, withinProject } from './observations.js'
import { discoverProjectRoot } from './scope.js'
import { readQueueSince } from './store.js'
import { sha256 } from './util.js'
import type { QueueRow, TaskRecord, TaskGroup } from './tasks.js'

interface CorrectionOptions {
  now?: number
  days?: number
}

interface CorrectionEvent {
  session: string
  at: string
  fingerprint: string
  taskId: string | null
  raw: string
}

interface OriginGroup {
  project: string
  tool: string
  source: unknown
  fingerprints: Map<string, Map<string, CorrectionEvent>>
}

export interface CorrectionEvidence {
  session: string
  at: string
  fingerprint: string
  taskId: string | null
}

export interface CorrectionCandidateView {
  id: string
  project: string
  tool: string
  source: unknown
  kind: string
  fingerprints: string[]
  evidence: CorrectionEvidence[]
  requiresScopeCheck: boolean
}

const digest = (value: string) => sha256(value).slice(0, 24)
const knownTools = new Set([...BUILTIN_ADAPTERS, ...KNOWN_EXTERNAL].map(({ id }) => id))
const byTime = (a: CorrectionEvent, b: CorrectionEvent) => a.at.localeCompare(b.at) || a.session.localeCompare(b.session) || a.fingerprint.localeCompare(b.fingerprint)

function correctionHashes(row: QueueRow, source: string | null): string[] {
  // 兼容早期原文引用。混合信号按引用过滤，不能因一条临时要求丢掉另一条明确纠正。
  const signals = row.signals.filter((s) => s?.type === 'S2' && Array.isArray(s.refs)).map((s) => ({
    ...s, refs: (s.refs as unknown[]).filter((ref) => typeof ref === 'string' && !isTemporaryCorrection(ref) &&
      !/^<(?:system-reminder|tool_result|local-command-stdout)\b/i.test(ref.trim())),
  }))
  return fingerprintsFor({ signals } as unknown as Parameters<typeof fingerprintsFor>[0], source).map(({ hash }) => hash)
}

async function collect(rows: QueueRow[], scope: string, cwd: string, now: number, days: number, warnings: Set<string>): Promise<Map<string, OriginGroup>> {
  const project = scope === 'project' ? discoverProjectRoot(cwd) : null
  const mechanisms = new Map(allAdapters({ cwd, kernelRoot: KERNEL_ROOT }).map((a) => [a.id, a.mechanism]))
  const groups = new Map<string, OriginGroup>()
  const events = new Map<QueueRow, CorrectionEvent[]>()
  for (const row of rows) {
    const source = origin(row, project)
    if (!source || isFixture(row) || (row.scope != null && row.scope !== scope) ||
        typeof row.ts !== 'string' || !(Date.parse(row.ts) <= now) || !/^[a-z0-9][a-z0-9_-]{0,63}$/i.test(row.tool as string) ||
        /^(?:unknown$|anon-)/i.test(row.session as string) || (row.session as string).length > 128 || row.session !== (row.session as string).trim() ||
        /[\x00-\x1f\x7f]/.test(row.session as string)) continue
    const root = projectOf(row, project)
    if (row.cwd != null && !withinProject(root, row.cwd)) continue
    const hashes = correctionHashes(row, source)
    if (!hashes.length) continue
    if (!groups.has(source)) groups.set(source, {
      project: digest(root as string), tool: knownTools.has(row.tool as string) ? row.tool as string : `custom-${digest(row.tool as string)}`,
      source: row.source, fingerprints: new Map(),
    })
    const { fingerprints } = groups.get(source)!
    const session = digest(row.session as string)
    const at = new Date(row.ts).toISOString()
    events.set(row, [])
    for (const fingerprint of hashes) {
      if (!fingerprints.has(fingerprint)) fingerprints.set(fingerprint, new Map())
      const sessions = fingerprints.get(fingerprint)!
      // 首次出现决定证据时间，重发和累计快照不能让旧纠正排到最前。
      if (sessions.has(session) && sessions.get(session)!.at <= at) continue
      const event: CorrectionEvent = { session, at, fingerprint, taskId: null, raw: row.session as string }
      sessions.set(session, event)
      events.get(row)!.push(event)
    }
  }
  if (events.size) {
    // 沿用任务报告对晚到、歧义和跨任务快照的处理。旧会话汇总 ID 不能当作任务 ID。
    const { buildTasks } = await import('./tasks.js')
    const report = buildTasks(scope, cwd, { now, days, rows: [...events.keys()], evidenceRows: { exposures: [], reads: [] },
      onTask(task: TaskRecord, group: TaskGroup) {
        for (const row of group.rows) {
          if (!group.prompts.length && !(observationSource(row, mechanisms) === 'plugin' && (row.taskHash || row.turn))) continue
          for (const event of events.get(row) ?? []) event.taskId = task.id
        }
      },
    })
    for (const warning of report.warnings) if (/boundaries|ambiguous task|conflicting host/.test(warning)) warnings.add(warning)
  }
  return groups
}

async function discover(scope: string, cwd: string, now: number, days: number) {
  const warnings = new Set<string>()
  if ((loadConfig(cwd).QUEUE_RETENTION_DAYS as number) < days) warnings.add('Window exceeds queue retention.')
  const onError = () => warnings.add('Unreadable queue data. Correction evidence may be incomplete.')
  let rows: QueueRow[] = []
  try { rows = readQueueSince(scope, now - days * 86400000, { cwd, onError }) as QueueRow[] } catch { onError() }
  const groups = await collect(rows, scope, cwd, now, days, warnings)
  const candidates: CorrectionCandidateView[] = []
  const sessions = new Map<string, string[]>()
  for (const [originKey, { project, tool, source, fingerprints }] of groups) {
    function add(kind: string, events: CorrectionEvent[]) {
      const hashes = [...new Set(events.map((e) => e.fingerprint))].sort()
      const evidence = events.map(({ session, at, fingerprint, taskId }) => ({ session, at, fingerprint, taskId }))
      const id = digest(JSON.stringify([scope, originKey, kind, hashes, kind === 'verify' ? evidence : null]))
      candidates.push({ id, project, tool, source, kind, fingerprints: hashes, evidence, requiresScopeCheck: true })
      sessions.set(id, events.map((e) => e.raw))
    }
    const singles: CorrectionEvent[] = []
    for (const matches of fingerprints.values()) {
      const events = [...matches.values()].sort(byTime)
      if (events.length === 1) singles.push(events[0])
      else add('exact', events.slice(-20)) // 与提案证据上限一致。
    }
    // 不推断摘要语义。仅在最近五个尚未重复的指纹中逐对核对，每个来源至多十对。
    const recent = singles.sort(byTime).slice(-5)
    for (const [i, first] of recent.entries()) {
      for (const second of recent.slice(i + 1)) if (first.session !== second.session) add('verify', [first, second])
    }
  }
  candidates.sort((a, b) => a.kind.localeCompare(b.kind) || b.evidence.at(-1)!.at.localeCompare(a.evidence.at(-1)!.at) || a.id.localeCompare(b.id))
  return { candidates, warnings: [...warnings], sessions }
}

export async function correctionCandidates(scope: string, cwd: string, { now = Date.now(), days = 30 }: CorrectionOptions = {}) {
  const { candidates, warnings } = await discover(scope, cwd, now, days)
  return { candidates, warnings }
}

// 仅审核写入提案时使用。重读队列并核对整个快照，不采信调用方提供的会话标识。
export async function correctionSessions(scope: string, cwd: string, candidate: CorrectionCandidateView | null | undefined, { now = Date.now(), days = 30 }: CorrectionOptions = {}) {
  const { candidates, sessions } = await discover(scope, cwd, now, days)
  const current = candidates.find((item) => item.id === candidate?.id)
  return current && isDeepStrictEqual(current, candidate) ? sessions.get(current.id)! : []
}
