import { die, loadConfig, out, resolvedScope } from './cli-core.mjs'
import { isFixture } from './lifecycle.mjs'
import { resolveLocale } from './locale.mjs'
import { fingerprintsFor, origin } from './observations.mjs'
import { assertDays } from './report.mjs'
import { discoverProjectRoot } from './scope.mjs'
import { readQueueSince } from './store.mjs'
import { sha256 } from './util.mjs'
import { isHostInjectedRef } from './views.mjs'

// 只归一化可辨认的错误码和句首纠正语。保留否定词、参数、数字和大小写。
function cause(type, ref, hash) {
  if (type === 'S1') {
    if (/\((?:error, )?exit -?\d+\)$/i.test(ref)) return null
    const codes = new Set(ref.match(/\b(?:(?!ERROR\b|EXIT\b)E[A-Z0-9_]{3,}|[A-Z]{2,}\d{3,})\b/g))
    const named = /^[\w.-]+Error\(([A-Z][A-Z0-9]+(?:_[A-Z0-9]+)+)(?:, exit -?\d+)?\)$/.exec(ref)
    if (named) return ['error-code', named[1]]
    if (codes.size === 1) return ['error-code', [...codes][0]]
    return ['exact', hash]
  }
  if (ref.startsWith('explicit#')) return ['exact', hash]
  const detail = ref.replace(/^(?:不对|不是这样|错了|又错了?|重做|重新做|还是不行|(?:this is |that is )?wrong\b|redo\b)[，,。.!！:：\s]*/i, '')
    .replace(/(?:[。.!！]+)$/, '').trim()
  return ['correction', detail]
}

export function buildPatterns(scope, cwd, { days = 30, now = Date.now() } = {}) {
  const start = now - days * 86400000
  const window = { days, start: new Date(start).toISOString(), end: new Date(now).toISOString() }
  const warnings = new Set()
  if (loadConfig(cwd).QUEUE_RETENTION_DAYS < days) warnings.add('Window exceeds queue retention.')
  const rows = readQueueSince(scope, start, { cwd, onError: () => warnings.add('Unreadable queue data. Counts may be incomplete.') })
  const project = scope === 'project' ? discoverProjectRoot(cwd) : null
  const clusters = new Map()
  for (const row of rows) {
    const ts = Date.parse(row?.ts)
    if (!(ts >= start && ts <= now) || isFixture(row) || (row.scope && row.scope !== scope)) continue
    const source = origin(row, project)
    if (!source) continue
    for (const signal of row.signals) {
      if (!['S1', 'S2'].includes(signal?.type) || !Array.isArray(signal.refs)) continue
      for (const raw of signal.refs) {
        if (typeof raw !== 'string') continue
        const ref = raw.trim().replace(/\s+/g, ' ')
        if (isHostInjectedRef(ref)) continue
        // 逐条通过 gaps 的证据检查，避免混合信号中的偏好和注入文本借用 explicit 计数。
        const [fp] = fingerprintsFor({ signals: [{ ...signal, refs: [ref] }] }, source)
        if (!fp) continue
        const key = cause(fp.signal, ref, fp.hash)
        if (!key) continue
        const hash = sha256(JSON.stringify([source, fp.signal, key])).slice(0, 16)
        if (!clusters.has(hash)) clusters.set(hash, {
          hash, signal: fp.signal, basis: key[0], sessions: new Set(), refs: new Set(), first: ts, last: ts,
        })
        const group = clusters.get(hash)
        group.sessions.add(row.session.trim())
        group.refs.add(fp.hash)
        group.first = Math.min(group.first, ts)
        group.last = Math.max(group.last, ts)
      }
    }
  }
  const groups = [...clusters.values()].filter((g) => g.sessions.size >= 2)
    .sort((a, b) => b.sessions.size - a.sessions.size || b.last - a.last || a.hash.localeCompare(b.hash))
    .map((g) => ({
      hash: g.hash, signal: g.signal, basis: g.basis, sessions: g.sessions.size, variants: g.refs.size,
      fingerprints: [...g.refs].sort().slice(0, 5), firstSeen: new Date(g.first).toISOString(), lastSeen: new Date(g.last).toISOString(),
    }))
  const note = 'Candidate causes from at least two distinct host sessions. Similar evidence does not establish a shared cause.'
  return { scope, window, total: groups.length, groups, warnings: [...warnings], note }
}

export function cmdPatterns(flags, args, cwd) {
  if (args.length || flags.write || flags.rollback || flags.file !== undefined) die('patterns is read-only and takes no arguments or file', 2)
  const scope = resolvedScope(flags, cwd)
  const days = Number(flags.days ?? 30)
  assertDays(days, 'patterns')
  const report = buildPatterns(scope, cwd, { days })
  const zh = resolveLocale(flags.locale) === 'zh'
  const labels = { 'error-code': '错误码', correction: '明确纠正', exact: '相同指纹' }
  const lines = [zh ? `候选根因（${scope}，近 ${days} 天）共 ${report.total} 组` : `Candidate causes (${scope}, last ${days}d) · ${report.total}`]
  for (const g of report.groups) {
    lines.push(`${g.hash}  ${g.signal}  ` + (zh ? `${labels[g.basis]}  ${g.sessions} 个会话，${g.variants} 种表达` : `${g.basis}  ${g.sessions} sessions, ${g.variants} variants`))
  }
  for (const warning of report.warnings) lines.push(zh ? (warning.startsWith('Window') ? '查询时间超过队列保留期。' : '队列读取不完整，计数可能偏低。') : warning)
  lines.push(zh ? '仅列出至少两个独立宿主会话中的线索，相似证据仍需人工确认根因。' : report.note)
  out(report, flags.json, lines.join('\n'))
}
