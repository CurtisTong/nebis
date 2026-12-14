import path from 'node:path'
import { die, loadConfig, out, resolvedScope } from './cli-core.mjs'
import { correctionCategory } from './hook.mjs'
import { isFixture } from './lifecycle.mjs'
import { discoverProjectRoot } from './scope.mjs'
import { listProposals, readMemory, readQueueSince } from './store.mjs'
import { sha256 } from './util.mjs'
import { PROPOSAL_ID } from './validate.mjs'
import { mergedLiveState } from './views.mjs'

const day = 86400000
const time = (value) => typeof value === 'string' ? Date.parse(value) : NaN
const iso = (ms) => new Date(ms).toISOString()
const known = (value) => typeof value === 'string' && value.trim() !== '' && value !== 'unknown'

// 取第一次失效的时间。替换版本后来回滚也不能把中间的观测归给原版本。
function endOfVersion(scope, cwd, proposal, history, rolledBack, start) {
  let end = rolledBack ? time(proposal.rolledBackAt ?? proposal.rollbackAt) : Infinity
  if (proposal.scope === 'skill') {
    for (const next of history) {
      if (next === proposal || next.scope !== 'skill' || next.target !== proposal.target) continue
      const applied = time(next.appliedAt)
      if (!(applied < start)) end = Math.min(end, applied)
    }
    if (end === Infinity && mergedLiveState(scope, proposal, { cwd }) !== 'live') return NaN
  }
  if (proposal.scope === 'memory' && proposal.memoryId && !rolledBack && proposal.action !== 'retire') {
    const entry = readMemory(scope, { cwd, onError: () => {} }).find((row) => row?.id === proposal.memoryId)
    if (entry?.status === 'superseded') return time(entry.supersededAt)
    if (entry?.status === 'retired') return time(entry.retiredAt)
    if (entry?.status !== 'merged') return NaN
  }
  return end
}

// 用户队列只存项目短名。用记录中的 cwd 还原根目录，不访问记录所指的文件系统。
function origin(row, project) {
  if (!['plugin', 'native-hook'].includes(row.source) || !known(row.tool) || !known(row.session)) return null
  if (!Array.isArray(row.signals) || !known(row.project)) return null
  let root = project
  if (project) {
    if (row.project !== path.basename(project) && row.project !== project) return null
  } else if (path.isAbsolute(row.project)) root = row.project
  else {
    if (!known(row.cwd) || !path.isAbsolute(row.cwd)) return null
    root = path.normalize(row.cwd)
    while (path.basename(root) !== row.project) {
      if (path.dirname(root) === root) return null
      root = path.dirname(root)
    }
  }
  return JSON.stringify([root, row.tool, row.source])
}

// 只接受带具体错误码或具名工具退出码的 S1。行号、通用工具名及裸退出码不能区分事件。
function specific(signal, ref) {
  if (signal.type === 'S1') {
    if (ref.includes('#')) return /^[\w.-]+:failure#[0-9a-f]{16}$/.test(ref)
    return /\b(?:(?!ERROR\b|EXIT\b)E[A-Z0-9_]{3,}|[A-Z]{2,}\d{3,})\b/.test(ref) ||
      /^(?!tool\()[\w.-]+\((?:error, )?exit -?\d+\)$/i.test(ref)
  }
  // 同一 S2 可能包含偏好和纠错，汇总的 explicit 数量不能替每个 ref 背书。
  if (signal.type !== 'S2' || !(signal.categories?.explicit > 0)) return false
  if (/^explicit#[0-9a-f]{16}$/.test(ref)) return true
  if (correctionCategory(ref) !== 'explicit') return false
  const detail = ref.replace(/不对|不是这样|不是这个|错了|又错|重做|重新来|重新做|还是不行|\b(?:wrong|redo|that'?s not|not what|please|this|is|it|again|i asked)\b/gi, '')
  return (detail.match(/\p{L}/gu) ?? []).length >= 4
}

function fingerprintsFor(row, source) {
  const result = []
  for (const signal of row.signals) {
    if (!Array.isArray(signal?.refs)) continue
    for (const raw of signal.refs) {
      if (typeof raw !== 'string') continue
      const ref = raw.trim().replace(/\s+/g, ' ')
      if (!specific(signal, ref)) continue
      const hash = sha256(JSON.stringify([source, signal.type, ref])).slice(0, 16)
      result.push({ signal: signal.type, hash, source: row.source })
    }
  }
  return result
}

function compare(rows, project, evidence, start, end, warnings) {
  const cited = new Map()
  for (const item of evidence) {
    if (known(item?.session) && ['S1', 'S2'].includes(item.signal)) {
      cited.set(JSON.stringify([item.session, item.signal]), new Map())
    }
  }
  const events = []
  const old = new Set()
  for (const row of rows) {
    const ts = time(row.ts)
    if (!Number.isFinite(ts) || ts >= end || isFixture(row)) continue
    const source = origin(row, project)
    if (!source) continue
    const session = JSON.stringify([source, row.session])
    if (ts < start) old.add(session)
    if (row.signals.length === 0 && row.outcome !== 'success') continue
    const refs = fingerprintsFor(row, source)
    events.push({ source, session, refs, before: ts < start, signals: row.signals })
    if (ts >= start) continue
    for (const ref of refs) {
      cited.get(JSON.stringify([row.session, ref.signal]))?.set(ref.hash, { source, ref })
    }
  }

  // 队列没有可验证的 step。一次引用对应多个具体错误时，不能任选其一或全部归因。
  const signatures = new Map()
  const sources = new Set()
  for (const matches of cited.values()) {
    if (matches.size !== 1) {
      warnings.add('Some cited evidence is missing, ambiguous or lacks a specific host reference in the before window.')
      continue
    }
    const { source, ref } = matches.values().next().value
    sources.add(source)
    signatures.set(ref.hash, ref)
  }
  const fingerprints = [...signatures.values()].sort((a, b) => a.hash.localeCompare(b.hash))
  if (!fingerprints.length) warnings.add('No specific fingerprint could be verified from cited pre-merge sessions.')
  function sample(before) {
    const sessions = new Set()
    const matched = new Set()
    for (const event of events) {
      if (event.before !== before || !sources.has(event.source)) continue
      if (!before && old.has(event.session)) continue
      sessions.add(event.session)
      if (event.refs.some((ref) => signatures.has(ref.hash))) matched.add(event.session)
      if (!before && event.signals.some((s) => fingerprints.some((f) => f.signal === s?.type) &&
          !event.refs.some((ref) => ref.signal === s.type))) warnings.add('Some later signals lack a comparable reference.')
    }
    return { sessions: sessions.size, matchedSessions: matched.size, rate: sessions.size ? Number((matched.size / sessions.size).toFixed(4)) : null }
  }
  return { fingerprints, before: sample(true), after: sample(false) }
}

export function cmdRecurrence(flags, args, cwd) {
  const [proposalId] = args
  if (args.length !== 1 || !PROPOSAL_ID.test(proposalId)) die('recurrence needs one proposal id (p-YYYYMMDD-NNN)', 2)
  const days = Number(flags.days ?? 7)
  if (!Number.isInteger(days) || days < 1 || days > 3650) die('recurrence --days must be an integer from 1 to 3650', 2)
  const scope = resolvedScope(flags, cwd)
  const warnings = new Set()
  const opts = { cwd, onError: () => warnings.add('Unreadable proposal history may hide a replacement.') }
  const rolled = listProposals(scope, 'rolled_back', opts)
  const history = [...listProposals(scope, 'merged', opts), ...rolled]
  const found = history.filter((p) => p.id === proposalId)
  if (found.length !== 1 || isFixture(found[0])) die('recurrence needs one local merged or rolled-back proposal', 2)
  const [proposal] = found
  const start = time(proposal.appliedAt)
  const now = Date.now()
  let until = NaN
  try {
    until = endOfVersion(scope, cwd, proposal, history, rolled.includes(proposal), start)
  } catch {
    warnings.add('Could not verify the current version of the merged artifact.')
  }
  const width = Math.min(days * day, now - start, until - start)
  let window = null
  const empty = { sessions: 0, matchedSessions: 0, rate: null }
  let samples = { fingerprints: [], before: empty, after: empty }
  let status = 'insufficient-data'
  if (!(width > 0)) {
    warnings.add('Missing or invalid appliedAt, rollback or replacement time, or no elapsed observation period.')
  } else {
    window = { days, beforeStart: iso(start - width), appliedAt: iso(start), afterEnd: iso(start + width) }
    if (start - width < now - loadConfig(cwd).QUEUE_RETENTION_DAYS * day) warnings.add('The comparison exceeds queue retention.')
    const onError = () => warnings.add('Skipped unreadable queue data.')
    let rows = []
    try {
      rows = readQueueSince(scope, start - width, { cwd, onError })
    } catch {
      // 合法 JSON 也可能是 null，存储层无法对这类记录按时间排序。
      onError()
    }
    const project = scope === 'project' ? discoverProjectRoot(cwd) : null
    samples = compare(rows, project, Array.isArray(proposal.evidence) ? proposal.evidence : [], start, start + width, warnings)
    if (samples.after.matchedSessions) status = 'observed'
    else if (!samples.after.sessions) warnings.add('No comparable new host sessions after the merge.')
    else if (!warnings.size) status = 'not-observed'
    if (width < days * day) warnings.add(until <= now ? 'Both windows shortened at rollback or replacement.' : 'Both windows shortened to elapsed time.')
  }
  const note = 'Exact normalized references within the same project, host and source. New sessions only after merge. Coverage varies and absence does not prove a fix.'
  const report = { scope, proposalId, status, window, ...samples, warnings: [...warnings], note }
  const count = (s) => s.rate === null ? 'n/a' : `${s.matchedSessions}/${s.sessions}`
  const lines = [`${scope} ${proposalId}  ${status}`, `Matched sessions before ${count(samples.before)} → after ${count(samples.after)}`]
  if (window) lines.push(`${window.beforeStart} → ${window.appliedAt} → ${window.afterEnd}`)
  for (const f of samples.fingerprints) lines.push(`${f.signal} ${f.source} ${f.hash}`)
  out(report, flags.json, [...lines, ...warnings, note].join('\n'))
}
