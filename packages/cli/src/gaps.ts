import { die, loadConfig, out, resolvedScope } from './cli-core.js'
import { isFixture } from './lifecycle.js'
import { fingerprintsFor, origin } from './observations.js'
import { assertDays } from './days.js'
import { discoverProjectRoot } from './scope.js'
import { listProposals, readQueueSince } from './store.js'
import { oneLine } from './text.js'
import { PROPOSAL_ID } from './validate.js'

const evidenceKey = (session: any, signal: any) => JSON.stringify([session, signal])

// 只在当前快照中归组。保留每个会话的首个位置，避免一次重试变成多份证据。
function collect(records: any, scope: any, cwd: any) {
  const project = scope === 'project' ? discoverProjectRoot(cwd) : null
  const groups = new Map()
  const pointers = new Map()
  for (const [index, row] of records.entries()) {
    if (isFixture(row) || (row?.scope && row.scope !== scope)) continue
    const source = origin(row, project)
    const ts = Date.parse(row?.ts)
    if (!source || !Number.isFinite(ts)) continue
    for (const { hash, signal } of fingerprintsFor(row, source)) {
      if (!groups.has(hash)) groups.set(hash, {
        hash, signal, tool: oneLine(row.tool, 64), source: row.source,
        first: ts, last: ts, sessions: new Map(), proposals: new Map(),
      })
      const group = groups.get(hash)
      group.first = Math.min(ts, group.first)
      group.last = Math.max(ts, group.last)
      if (!group.sessions.has(row.session)) group.sessions.set(row.session, index)
      const key = evidenceKey(row.session, signal)
      // 提案只有 session + signal，出现多义引用时不能随意选其中一条。
      if (!pointers.has(key)) pointers.set(key, group)
      else if (pointers.get(key) !== group) pointers.set(key, null)
    }
  }
  const repeated = [...groups.values()].filter((g: any) => g.sessions.size >= 2)
  repeated.sort((a: any, b: any) => b.sessions.size - a.sessions.size || b.last - a.last || a.hash.localeCompare(b.hash))
  return { repeated, pointers }
}

export function repeatedInBatch(records: any, scope: any, cwd: any) {
  return collect(records, scope, cwd).repeated.slice(0, 3).map((g: any) => ({
    hash: g.hash, signal: g.signal, tool: g.tool, sessions: g.sessions.size,
    recordIndexes: [...g.sessions.values()].slice(0, 3),
  }))
}

export function buildGaps(scope: any, cwd: any, { days = 30, limit = 10, now = Date.now(), tool, show }: any = {}) {
  const start = now - days * 86400000
  const window = { days, start: new Date(start).toISOString(), end: new Date(now).toISOString() }
  const warnings = new Set()
  if (loadConfig(cwd).QUEUE_RETENTION_DAYS < days) warnings.add('Window exceeds queue retention.')
  const records = readQueueSince(scope, start, { cwd, onError: () => warnings.add('Unreadable queue data. Counts may be incomplete.') })
  const visible = records.filter((row: any) => Date.parse(row.ts) <= now)
  const { repeated, pointers } = collect(visible, scope, cwd)
  for (const bucket of ['pending', 'merged']) {
    const proposals = listProposals(scope, bucket, { cwd, onError: () => warnings.add('Unreadable proposals. Check coverage before filing.') })
    for (const proposal of proposals) {
      if (isFixture(proposal) || !PROPOSAL_ID.test(proposal.id) || !Array.isArray(proposal.evidence)) continue
      for (const item of proposal.evidence) {
        const group = pointers.get(evidenceKey(item?.session, item?.signal))
        if (group) group.proposals.set(proposal.id, { id: proposal.id, bucket })
      }
    }
  }
  const selected = repeated.filter((g: any) => !tool || g.tool === tool)
  const listed = show ? selected.filter((g: any) => g.hash === show) : selected.slice(0, limit)
  const groups = listed.map((g: any) => {
    const proposals = [...g.proposals.values()]
    const next = proposals.some((p: any) => p.bucket === 'pending') ? 'review' : proposals.length ? 'recurrence' : 'investigate'
    return {
      hash: g.hash, signal: g.signal, tool: g.tool, source: g.source, sessions: g.sessions.size,
      firstSeen: new Date(g.first).toISOString(), lastSeen: new Date(g.last).toISOString(), proposals, next,
      // 默认报告不带会话标识。明确展开时只给追溯位置，不暴露引用原文。
      ...(show ? { samples: [...g.sessions].slice(-3).map(([session, index]: any) => ({
        session: oneLine(session, 128), ts: new Date(visible[index].ts).toISOString(),
      })) } : {}),
    }
  })
  const note = 'Exact references in at least two distinct host sessions. A repeated signal is a lead for review. Proposal links reflect shared evidence only.'
  return { scope, window, total: selected.length, truncated: listed.length < selected.length, groups, warnings: [...warnings], note }
}

export function cmdGaps(flags: any, args: any, cwd: any) {
  if (args.length || flags.write || flags.rollback) die('gaps is read-only and takes no positional arguments', 2)
  const scope = resolvedScope(flags, cwd)
  const days = Number(flags.days ?? 30)
  const limit = Number(flags.limit ?? 10)
  assertDays(days, 'gaps')
  if (!Number.isInteger(limit) || limit < 1 || limit > 50) die('gaps --limit must be an integer from 1 to 50', 2)
  if (flags.show !== undefined && !/^[0-9a-f]{16}$/.test(flags.show)) die('gaps --show needs a 16-character fingerprint', 2)
  const report = buildGaps(scope, cwd, { days, limit, tool: flags.tool, show: flags.show })
  const { groups, total, warnings, note } = report
  if (flags.show && !groups.length) die('No repeated signal with this fingerprint in the selected window', 2)
  const lines = [`Knowledge gaps (${scope}, last ${days}d) · ${groups.length}/${total}`]
  for (const group of groups) {
    const ids = group.proposals.map((p: any) => p.id).join(', ')
    lines.push(`${group.hash}  ${group.tool}/${group.signal}  ${group.sessions} sessions  ${group.next}${ids ? ` ${ids}` : ''}`)
    for (const sample of group.samples ?? []) lines.push(`  ${sample.ts}  session ${sample.session}`)
  }
  out(report, flags.json, [...lines, ...warnings, note].join('\n'))
}
