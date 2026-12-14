import { die, loadConfig, out, resolvedScope } from './cli-core.mjs'
import { isExplicitCorrection } from './observations.mjs'
import { readQueueSince } from './store.mjs'
import { oneLine } from './text.mjs'

function sample() {
  return { sessions: new Set(), failures: new Set(), corrections: new Set(), records: 0, recordsWithTokens: 0, tokens: 0 }
}

function summary(group) {
  const sessions = group.sessions.size
  const rate = (count) => sessions ? Number((count / sessions).toFixed(4)) : null
  return {
    sessions, records: group.records,
    failedSessions: group.failures.size, failureRate: rate(group.failures.size),
    correctedSessions: group.corrections.size, correctionRate: rate(group.corrections.size),
    recordsWithTokens: group.recordsWithTokens,
    reportedTokens: group.recordsWithTokens ? group.tokens : null,
  }
}

// 每个窗口独立计算。长会话可以横跨两个窗口，窗口内的重试只计一次。
export function buildOutcomes(scope, cwd, { days = 7, now = Date.now(), tool } = {}) {
  const width = days * 86400000
  const start = now - 2 * width
  const retentionDays = loadConfig(cwd).QUEUE_RETENTION_DAYS
  const warnings = []
  if (retentionDays < 2 * days) warnings.push(`Queue retention (${retentionDays}d) is shorter than the comparison (${2 * days}d).`)
  const rows = readQueueSince(scope, start, { cwd, onError: ({ file }) => warnings.push(`Skipped unreadable queue: ${oneLine(file)}`) })
  const groups = new Map()
  let excluded = 0
  for (const row of rows) {
    if (tool && row.tool !== tool) continue
    const ts = Date.parse(row.ts)
    if (!['plugin', 'native-hook'].includes(row.source) || !Number.isFinite(ts) || ts > now ||
        typeof row.tool !== 'string' || !row.session || !Array.isArray(row.signals)) {
      excluded++
      continue
    }
    if (!groups.has(row.tool)) groups.set(row.tool, { previous: sample(), current: sample() })
    const bucket = groups.get(row.tool)[ts < now - width ? 'previous' : 'current']
    const key = JSON.stringify([row.project, row.session])
    bucket.sessions.add(key)
    bucket.records++
    for (const signal of row.signals) {
      if (signal?.type === 'S1') bucket.failures.add(key)
      if (isExplicitCorrection(signal)) bucket.corrections.add(key)
    }
    const count = row.tokens?.in + row.tokens?.out
    if (Number.isSafeInteger(count) && count > 0) {
      bucket.recordsWithTokens++
      bucket.tokens += count
    }
  }
  const tools = [...groups.keys()].sort().map((tool) => {
    const { previous, current } = groups.get(tool)
    return { tool, previous: summary(previous), current: summary(current) }
  })
  const window = { days, previousStart: new Date(start).toISOString(), currentStart: new Date(now - width).toISOString(), end: new Date(now).toISOString() }
  const note = 'Observed sessions only. Capture coverage and task mix can change. These signals do not measure time saved.'
  return { scope, window, tools, excluded, warnings, note }
}

export function cmdOutcomes(flags, cwd) {
  const scope = resolvedScope(flags, cwd)
  const days = Number(flags.days ?? 7)
  if (!Number.isInteger(days) || days < 1 || days > 3650) die('outcomes --days must be an integer from 1 to 3650', 2)
  const report = buildOutcomes(scope, cwd, { days, tool: flags.tool })
  const { tools, excluded, warnings, note } = report
  const ratio = (n, total) => total ? `${n}/${total}` : 'n/a'
  const lines = [`${scope} · previous ${days}d → current ${days}d · ${excluded} excluded`]
  for (const { tool, previous, current } of tools) {
    const render = (s) => `S1 ${ratio(s.failedSessions, s.sessions)}, explicit S2 ${ratio(s.correctedSessions, s.sessions)}, reported tokens ${s.reportedTokens ?? 'n/a'} (${ratio(s.recordsWithTokens, s.records)} records)`
    lines.push(`${oneLine(tool)}  ${render(previous)} → ${render(current)}`)
  }
  if (!tools.length) lines.push('No observed sessions in either window.')
  out(report, flags.json, [...lines, ...warnings, note].join('\n'))
}
