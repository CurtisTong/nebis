import { die, loadConfig, out, resolvedScope } from './cli-core.js'
import { isFixture } from './lifecycle.js'
import { resolveLocale } from './locale.js'
import { fingerprintsFor, origin } from './observations.js'
import { assertDays } from './days.js'
import { discoverProjectRoot } from './scope.js'
import { readQueueSince } from './store.js'
import { sha256 } from './util.js'
import { isHostInjectedRef } from './views.js'
import type { CliFlags } from './types.js'
import type { QueueRecord, QueueSignal } from './store.js'

/** A queued turn row that passed `readQueueSince`'s timestamp filter. */
type PatternRow = QueueRecord & { signals: QueueSignal[] }

interface PatternCluster {
  hash: string
  signal: string
  basis: string
  category: string
  source: string | undefined
  originHash: string
  sessions: Set<string>
  refs: Set<string>
  first: number
  last: number
}

// 分类只用于解释。聚类仍按具体错误码或指纹，不能把同类故障当成同一根因。
function errorCode(ref: string) {
  if (ref.includes('#')) return null
  const named = /^[\w.-]+Error\(([A-Z][A-Z0-9]+(?:_[A-Z0-9]+)+)(?:, exit -?\d+)?\)$/.exec(ref)
  if (named) return named[1]
  const codes = new Set<string>(ref.match(/\b(?:(?!ERROR\b|EXIT\b)E[A-Z0-9_]{3,}|[A-Z]{2,}\d{3,})\b/g))
  return codes.size === 1 ? [...codes][0] : null
}

export function evidenceCategory(type: string, ref: string) {
  if (type === 'S2') return 'feedback'
  const code = errorCode(ref)
  if (!code) return 'unknown'
  if (/^(?:ENOENT|EACCES|EPERM|ENOSPC|EMFILE|EEXIST|ENOTDIR|EISDIR|EADDRINUSE|ECONN\w+|ENET\w+|EHOST\w+|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|(?:ERR_)?MODULE_NOT_FOUND)$/.test(code)) return 'environment'
  if (/^(?:EINVAL|E2BIG|EARGS|ERR_OUT_OF_RANGE)$|(?:^|_)(?:ARG|ARGS|ARGUMENTS?|PARAMS?|PARAMETERS?|OPTIONS?|FLAGS?)(?:_|$)/.test(code)) return 'parameters'
  if (/^(?:TS\d{3,}|CS\d{3,}|E\d{4}|ERR_ASSERTION|(?:ERR_)?(?:SYNTAX|REFERENCE|TYPE|COMPILE)_ERROR)$/.test(code)) return 'code'
  return 'unknown'
}

// 宿主可能只返回全大写的工具名（如 EDIT），这也会命中宽泛的错误码正则。
export function genericFailure(ref: string) {
  return /(?:\((?:error, )?exit -?\d+\)|:(?:failure|error))$/i.test(ref) ||
    (/^[A-Z]+$/.test(ref) && evidenceCategory('S1', ref) === 'unknown')
}

// 只归一化可辨认的错误码和句首纠正语。保留否定词、参数、数字和大小写。
function cause(type: string, ref: string, hash: string): string[] | null {
  if (type === 'S1') {
    if (genericFailure(ref)) return null
    const code = errorCode(ref)
    return code ? ['error-code', code] : ['exact', hash]
  }
  if (ref.startsWith('explicit#')) return ['exact', hash]
  const detail = ref.replace(/^(?:不对|不是这样|错了|又错了?|重做|重新做|还是不行|(?:this is |that is )?wrong\b|redo\b)[，,。.!！:：\s]*/i, '')
    .replace(/(?:[。.!！]+)$/, '').trim()
  return ['correction', detail]
}

export function buildPatterns(
  scope: string,
  cwd: string,
  { days = 30, now = Date.now() }: { days?: number; now?: number } = {},
) {
  const start = now - days * 86400000
  const window = { days, start: new Date(start).toISOString(), end: new Date(now).toISOString() }
  const warnings = new Set<string>()
  if ((loadConfig(cwd).QUEUE_RETENTION_DAYS as number) < days) warnings.add('Window exceeds queue retention.')
  const onError = () => warnings.add('Unreadable queue data. Counts may be incomplete.')
  let rows: PatternRow[] = []
  try { rows = readQueueSince(scope, start, { cwd, onError }) as PatternRow[] } catch { onError() }
  const project = scope === 'project' ? discoverProjectRoot(cwd) : null
  const clusters = new Map<string, PatternCluster>()
  for (const row of rows) {
    const ts = Date.parse(row?.ts)
    if (!(ts >= start && ts <= now) || isFixture(row) || (row.scope && row.scope !== scope)) continue
    const source = origin(row, project)
    if (!source || /^(?:anon-|unknown$)/.test(row.session.trim())) continue
    for (const signal of row.signals) {
      if (!(signal?.type === 'S1' || signal?.type === 'S2') || !Array.isArray(signal.refs)) continue
      for (const raw of signal.refs) {
        if (typeof raw !== 'string') continue
        const ref = raw.trim().replace(/\s+/g, ' ')
        if (isHostInjectedRef(ref)) continue
        // 逐条通过 gaps 的证据检查，避免混合信号中的偏好和注入文本借用 explicit 计数。
        const [fp] = fingerprintsFor({ signals: [{ ...signal, refs: [ref] }] }, source)
        if (!fp) continue
        const key = cause(fp.signal as string, ref, fp.hash)
        if (!key) continue
        const hash = sha256(JSON.stringify([source, fp.signal, key])).slice(0, 16)
        if (!clusters.has(hash)) clusters.set(hash, {
          hash, signal: fp.signal as string, basis: key[0], category: evidenceCategory(fp.signal as string, ref),
          source: row.source, originHash: sha256(source).slice(0, 16), sessions: new Set<string>(), refs: new Set<string>(), first: ts, last: ts,
        })
        const group = clusters.get(hash)!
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
      category: g.category, confidence: g.category === 'unknown' ? 'low' : 'medium', source: g.source, originHash: g.originHash,
      fingerprints: [...g.refs].sort().slice(0, 5), firstSeen: new Date(g.first).toISOString(), lastSeen: new Date(g.last).toISOString(),
    }))
  const note = 'Candidate causes from at least two distinct host sessions. Similar evidence does not establish a shared cause.'
  return { scope, window, total: groups.length, groups, warnings: [...warnings], note }
}

export function cmdPatterns(flags: CliFlags, args: string[], cwd: string) {
  if (args.length || flags.apply || flags.write || flags.rollback || flags.file !== undefined) die('patterns is read-only and takes no arguments or file', 2)
  const scope = resolvedScope(flags, cwd)
  const days = Number(flags.days ?? 30)
  assertDays(days, 'patterns')
  const report = buildPatterns(scope, cwd, { days })
  const zh = resolveLocale(flags.locale) === 'zh'
  const labels: Record<string, string> = { 'error-code': '错误码', correction: '明确纠正', exact: '相同指纹' }
  const categories: Record<string, string> = { environment: '环境', parameters: '参数', code: '代码', feedback: '反馈', unknown: '未知' }
  const lines = [zh ? `候选根因（${scope}，近 ${days} 天）共 ${report.total} 组` : `Candidate causes (${scope}, last ${days}d) · ${report.total}`]
  for (const g of report.groups) {
    const summary = zh ? `${categories[g.category]}（置信度${g.confidence === 'low' ? '低' : '中'}）  ${labels[g.basis]}  ${g.sessions} 个会话，${g.variants} 种表达` :
      `${g.category} (${g.confidence} confidence)  ${g.basis}  ${g.sessions} sessions, ${g.variants} variants`
    lines.push(`${g.hash}  ${g.signal}  ${summary}  ${g.source}#${g.originHash}`)
  }
  for (const warning of report.warnings) lines.push(zh ? (warning.startsWith('Window') ? '查询时间超过队列保留期。' : '队列读取不完整，计数可能偏低。') : warning)
  lines.push(zh ? '仅列出至少两个独立宿主会话中的线索，相似证据仍需人工确认根因。' : report.note)
  out(report, flags.json, lines.join('\n'))
}
