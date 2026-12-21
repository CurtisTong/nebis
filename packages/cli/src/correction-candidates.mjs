import { isDeepStrictEqual } from 'node:util'
import { BUILTIN_ADAPTERS, KNOWN_EXTERNAL, allAdapters, observationSource } from './adapters.mjs'
import { KERNEL_ROOT, loadConfig } from './cli-core.mjs'
import { isTemporaryCorrection } from './hook.mjs'
import { isFixture } from './lifecycle.mjs'
import { fingerprintsFor, origin, projectOf, withinProject } from './observations.mjs'
import { discoverProjectRoot } from './scope.mjs'
import { readQueueSince } from './store.mjs'
import { sha256 } from './util.mjs'

const digest = (value) => sha256(value).slice(0, 24)
const knownTools = new Set([...BUILTIN_ADAPTERS, ...KNOWN_EXTERNAL].map(({ id }) => id))
const byTime = (a, b) => a.at.localeCompare(b.at) || a.session.localeCompare(b.session) || a.fingerprint.localeCompare(b.fingerprint)

function correctionHashes(row, source) {
  // 兼容早期原文引用。混合信号按引用过滤，不能因一条临时要求丢掉另一条明确纠正。
  const signals = row.signals.filter((s) => s?.type === 'S2' && Array.isArray(s.refs)).map((s) => ({
    ...s, refs: s.refs.filter((ref) => typeof ref === 'string' && !isTemporaryCorrection(ref) &&
      !/^<(?:system-reminder|tool_result|local-command-stdout)\b/i.test(ref.trim())),
  }))
  return fingerprintsFor({ signals }, source).map(({ hash }) => hash)
}

async function collect(rows, scope, cwd, now, days, warnings) {
  const project = scope === 'project' ? discoverProjectRoot(cwd) : null
  const mechanisms = new Map(allAdapters({ cwd, kernelRoot: KERNEL_ROOT }).map((a) => [a.id, a.mechanism]))
  const groups = new Map()
  const events = new Map()
  for (const row of rows) {
    const source = origin(row, project)
    if (!source || isFixture(row) || (row.scope != null && row.scope !== scope) ||
        typeof row.ts !== 'string' || !(Date.parse(row.ts) <= now) || !/^[a-z0-9][a-z0-9_-]{0,63}$/i.test(row.tool) ||
        /^(?:unknown$|anon-)/i.test(row.session) || row.session.length > 128 || row.session !== row.session.trim() ||
        /[\x00-\x1f\x7f]/.test(row.session)) continue
    const root = projectOf(row, project)
    if (row.cwd != null && !withinProject(root, row.cwd)) continue
    const hashes = correctionHashes(row, source)
    if (!hashes.length) continue
    if (!groups.has(source)) groups.set(source, {
      project: digest(root), tool: knownTools.has(row.tool) ? row.tool : `custom-${digest(row.tool)}`,
      source: row.source, fingerprints: new Map(),
    })
    const { fingerprints } = groups.get(source)
    const session = digest(row.session)
    const at = new Date(row.ts).toISOString()
    events.set(row, [])
    for (const fingerprint of hashes) {
      if (!fingerprints.has(fingerprint)) fingerprints.set(fingerprint, new Map())
      const sessions = fingerprints.get(fingerprint)
      // 首次出现决定证据时间，重发和累计快照不能让旧纠正排到最前。
      if (sessions.has(session) && sessions.get(session).at <= at) continue
      const event = { session, at, fingerprint, taskId: null, raw: row.session }
      sessions.set(session, event)
      events.get(row).push(event)
    }
  }
  if (events.size) {
    // 沿用任务报告对晚到、歧义和跨任务快照的处理。旧会话汇总 ID 不能当作任务 ID。
    const { buildTasks } = await import('./tasks.mjs')
    const report = buildTasks(scope, cwd, { now, days, rows: [...events.keys()], evidenceRows: { exposures: [], reads: [] },
      onTask(task, group) {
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

async function discover(scope, cwd, now, days) {
  const warnings = new Set()
  if (loadConfig(cwd).QUEUE_RETENTION_DAYS < days) warnings.add('Window exceeds queue retention.')
  const onError = () => warnings.add('Unreadable queue data. Correction evidence may be incomplete.')
  let rows = []
  try { rows = readQueueSince(scope, now - days * 86400000, { cwd, onError }) } catch { onError() }
  const groups = await collect(rows, scope, cwd, now, days, warnings)
  const candidates = []
  const sessions = new Map()
  for (const [originKey, { project, tool, source, fingerprints }] of groups) {
    function add(kind, events) {
      const hashes = [...new Set(events.map((e) => e.fingerprint))].sort()
      const evidence = events.map(({ session, at, fingerprint, taskId }) => ({ session, at, fingerprint, taskId }))
      const id = digest(JSON.stringify([scope, originKey, kind, hashes, kind === 'verify' ? evidence : null]))
      candidates.push({ id, project, tool, source, kind, fingerprints: hashes, evidence, requiresScopeCheck: true })
      sessions.set(id, events.map((e) => e.raw))
    }
    const singles = []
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
  candidates.sort((a, b) => a.kind.localeCompare(b.kind) || b.evidence.at(-1).at.localeCompare(a.evidence.at(-1).at) || a.id.localeCompare(b.id))
  return { candidates, warnings: [...warnings], sessions }
}

export async function correctionCandidates(scope, cwd, { now = Date.now(), days = 30 } = {}) {
  const { candidates, warnings } = await discover(scope, cwd, now, days)
  return { candidates, warnings }
}

// 仅审核写入提案时使用。重读队列并核对整个快照，不采信调用方提供的会话标识。
export async function correctionSessions(scope, cwd, candidate, { now = Date.now(), days = 30 } = {}) {
  const { candidates, sessions } = await discover(scope, cwd, now, days)
  const current = candidates.find((item) => item.id === candidate?.id)
  return current && isDeepStrictEqual(current, candidate) ? sessions.get(current.id) : []
}
