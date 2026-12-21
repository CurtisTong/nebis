import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { die, out } from './cli-core.mjs'
import { exposureKey, projectDigest } from './exposure-key.mjs'
import { chineseText } from './locale.mjs'
import { billingOf } from './record.mjs'
import { findProjectRoot } from './scope.mjs'
import { sqliteUsage } from './sqlite-usage.mjs'
import { layout, protectStats } from './store.mjs'
import { sha256, withFileLock } from './util.mjs'

const day = 86400000
const count = (n) => Number.isSafeInteger(n) && n >= 0 ? n : null
const digest = (id) => sha256(String(id)).slice(0, 24)
const shortHash = (s) => typeof s === 'string' && /^[a-f0-9]{24}$/.test(s)
const messages = {
  incomplete: ['Some requests lack verified billing data.', '部分请求缺少可核验的计费数据。'],
  totals: ['Token totals disagree. Provider totals take precedence.', '令牌总量不一致，优先使用供应商总量。'],
  turns: ['Some turn counts could not be attributed.', '部分轮次计数无法归属。'],
  skipped: ['Skipped requests without an ID.', '已跳过缺少标识的请求。'],
}

function identifier(value) {
  if (typeof value !== 'string' || !/^[a-z0-9][a-z0-9._+@$/:-]{0,159}$/i.test(value) ||
      /\/\/|\.\.|\/$|^[a-z]:\/|^(?:unknown|users|home|private|tmp|var)(?:$|\/)|(?:^|[/:@])(?:sk-|gh[pousr]_|github_pat_|AIza|AKIA|ASIA|Bearer\b|glpat-|xox[baprs]-)/i.test(value)) return null
  return value
}

function measured(row, model, warnings) {
  const providerTotal = count(row.provider_total_tokens)
  const computed = count(row.computed_total_tokens)
  if (providerTotal !== null && computed !== null && providerTotal !== computed) warnings.add('totals')
  // 有些宿主缺报时计算出的合计默认为 0，不能据此认定请求免费。
  const tokens = providerTotal ?? (computed === 0 && (count(row.input_tokens) === null || count(row.output_tokens) === null) ? null : computed)
  const output = count(row.output_tokens)
  const raw = count(row.input_tokens)
  const cacheRead = count(row.cache_read_input_tokens)
  const cacheWrite = count(row.cache_creation_input_tokens)
  let billing = null
  const provider = model?.includes('/') ? model.split('/')[0] : identifier(row.provider_id)
  if (provider && !provider.includes('/') && [tokens, output, raw, cacheRead, cacheWrite].every((v) => v !== null)) {
    // 宿主输入可能包含缓存读、包含读写或已拆分。只有与总量完全相符才计价。
    const input = tokens - output - cacheRead - cacheWrite
    if (input >= 0 && [input, input + cacheRead, input + cacheRead + cacheWrite].includes(raw)) {
      billing = billingOf({ provider, model, input, output, cacheRead, cacheWrite })
    }
  }
  if (!billing) warnings.add('incomplete')
  return { tokens, billing }
}

function normalize(source, cwd, warnings) {
  const roots = new Map()
  const requests = new Map()
  const turns = new Map()
  for (const row of source) {
    if (!row.id?.trim()) {
      warnings.add('skipped')
      continue
    }
    if (!roots.has(row.root)) roots.set(row.root, exposureKey('zcode', row.root, cwd))
    const requestId = sha256(row.id)
    const model = identifier(row.model_id)
    const turn = row.turn_id == null || !String(row.turn_id).trim() ? null : digest(row.turn_id)
    const entry = {
      ts: new Date(row.started_at).toISOString(), ...roots.get(row.root), requestId, turn,
      child: row.sid !== row.root, retry: count(row.attempt_index) > 0 || count(row.retry_count) > 0,
      model, variant: identifier(row.variant), ...measured(row, model, warnings),
      toolCalls: count(row.tool_call_count), toolErrors: null,
    }
    if (requests.has(requestId)) {
      if (!isDeepStrictEqual(requests.get(requestId), entry)) throw new Error('Conflicting request IDs')
      continue
    }
    requests.set(requestId, entry)
    if (!turn) continue
    const key = JSON.stringify([row.sid, turn])
    if (!turns.has(key)) turns.set(key, { entries: [], requests: count(row.turn_model_request_count),
      calls: count(row.turn_tool_call_count), errors: count(row.turn_tool_error_count) })
    turns.get(key).entries.push(entry)
  }
  // 轮次汇总不能复制到每个请求。优先保留逐请求调用量，缺失时才用完整轮次的汇总。
  for (const { entries, requests, calls, errors } of turns.values()) {
    if (requests !== entries.length) {
      if (calls !== null || errors !== null) warnings.add('turns')
      continue
    }
    entries[0].toolErrors = errors
    // 汇总只挂在首条请求上，保留后续请求的未知值。跨窗口只取到部分请求时不摊派总数。
    if (entries.length > 1 && (errors !== null || calls !== null)) {
      entries[0].turnTotals = { requests, calls, errors }
    }
    if (calls === null) continue
    const missing = entries.filter((r) => r.toolCalls === null)
    const known = entries.reduce((sum, r) => sum + (r.toolCalls ?? 0), 0)
    if (missing.length === entries.length) entries[0].toolCalls = calls
    else if (missing.length === 1 && calls >= known) missing[0].toolCalls = calls - known
    else if (missing.length || known !== calls) warnings.add('turns')
  }
  return requests
}

function checkRegular(file) {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false })
  if (stat && (!stat.isFile() || stat.nlink !== 1)) throw new Error('Unsafe sync file')
  return Boolean(stat)
}

function storage(cwd, create = false) {
  const { root, stats } = layout('project', { cwd })
  for (const dir of [root, stats]) {
    if (create) fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
    const stat = fs.lstatSync(dir, { throwIfNoEntry: false })
    if (stat && (!stat.isDirectory() || fs.realpathSync(dir) !== dir)) throw new Error('Unsafe stats directory')
  }
  return path.join(stats, 'sync-zcode.json')
}

function validRow(r, project) {
  const totals = r?.turnTotals
  if (totals !== undefined && (!totals || !r.turn || Object.keys(totals).length !== 3 ||
      !Number.isSafeInteger(totals.requests) || totals.requests < 2 ||
      count(totals.calls) !== totals.calls || count(totals.errors) !== totals.errors)) return false
  if (!r || Object.keys(r).length !== (totals ? 15 : 14) || r.project !== project || r.tool !== 'zcode' ||
      !shortHash(r.session) || (r.turn !== null && !shortHash(r.turn)) ||
      typeof r.requestId !== 'string' || !/^[a-f0-9]{64}$/.test(r.requestId) ||
      typeof r.ts !== 'string' || !Number.isFinite(Date.parse(r.ts)) || new Date(r.ts).toISOString() !== r.ts ||
      typeof r.child !== 'boolean' || typeof r.retry !== 'boolean' ||
      identifier(r.model) !== r.model || identifier(r.variant) !== r.variant ||
      [r.tokens, r.toolCalls, r.toolErrors].some((v) => count(v) !== v)) return false
  if (r.billing === null) return true
  const b = billingOf(r.billing)
  return b && isDeepStrictEqual(b, r.billing) && b.model === r.model && identifier(b.provider) && !b.provider.includes('/') &&
    (!b.model.includes('/') || b.model.startsWith(b.provider + '/')) &&
    b.input + b.output + b.cacheRead + b.cacheWrite === r.tokens
}

function load(file, project) {
  const rows = new Map()
  if (!checkRegular(file)) return { rows, coverage: {} }
  const data = JSON.parse(fs.readFileSync(file, 'utf8'))
  if (data.version !== 1 || data.project !== project || !Array.isArray(data.rows)) throw new Error('Invalid sync store')
  for (const r of data.rows) {
    if (!validRow(r, project) || rows.has(r.requestId)) throw new Error('Invalid request')
    rows.set(r.requestId, r)
  }
  // 旧快照的 through 缺少查询起点，只校验格式，不能据此覆盖匿名 Stop。
  const { through = {}, coverage = {} } = data
  const sessions = new Set([...rows.values()].map((r) => r.session))
  const now = Date.now()
  if (!through || typeof through !== 'object' || Array.isArray(through) || Object.entries(through).some(([session, at]) =>
    !sessions.has(session) || count(at) === null || at > now)) throw new Error('Invalid sync coverage')
  if (!coverage || typeof coverage !== 'object' || Array.isArray(coverage)) throw new Error('Invalid sync coverage')
  for (const [session, ranges] of Object.entries(coverage)) {
    if (!sessions.has(session) || !Array.isArray(ranges) || !ranges.length || ranges.some((range, i) =>
      !Array.isArray(range) || range.length !== 2 || range.some((at) => count(at) === null || at > now) ||
      range[0] > range[1] || (i && range[0] <= ranges[i - 1][1]))) throw new Error('Invalid sync coverage')
  }
  return { rows, coverage }
}

export function readSynced(scope, cwd, { now = Date.now(), days = 30 } = {}) {
  if (scope !== 'project' || !findProjectRoot(cwd)) return { rows: [], warnings: [] }
  try {
    const { rows: saved, coverage } = load(storage(cwd), projectDigest(cwd))
    const rows = [...saved.values()].filter(({ ts }) => Date.parse(ts) >= now - days * day && Date.parse(ts) <= now)
    return rows.length ? { rows, coverage, warnings: [] } : { rows, warnings: [] }
  } catch {
    return { rows: [], warnings: ['Could not verify synced ZCode usage.'] }
  }
}

function save(file, project, requests, coverage) {
  protectStats(path.dirname(file))
  const rows = [...requests.values()].sort((a, b) => a.ts.localeCompare(b.ts) || a.requestId.localeCompare(b.requestId))
  const tmp = `${file}.${randomUUID()}.tmp`
  const fd = fs.openSync(tmp, 'wx', 0o600)
  try {
    try {
      fs.writeFileSync(fd, JSON.stringify({ version: 1, project, rows, coverage }) + '\n')
      fs.fsyncSync(fd)
    } finally {
      fs.closeSync(fd)
    }
    fs.renameSync(tmp, file)
  } catch (error) {
    fs.unlinkSync(tmp)
    throw error
  }
}

// 只合并相接或重叠的闭区间，避免两次查询之间的空档也被视为已同步。
function addWindow(ranges, start, end) {
  const merged = []
  for (const [from, to] of [...ranges, [start, end]].sort((a, b) => a[0] - b[0])) {
    const last = merged.at(-1)
    if (last && from <= last[1] + 1) last[1] = Math.max(last[1], to)
    else merged.push([from, to])
  }
  return merged
}

function merge(cwd, incoming, write, start, now) {
  const project = projectDigest(cwd)
  const file = storage(cwd, write && incoming.size > 0)
  const update = () => {
    const { rows: saved, coverage } = load(file, project)
    let inserted = 0
    let updated = 0
    const sessions = new Map()
    for (const [id, r] of incoming) {
      const old = saved.get(id)
      if (!validRow(r, project) || (old && old.session !== r.session)) throw new Error('Invalid request')
      const changed = !isDeepStrictEqual(r, old)
      if (!old) inserted++
      else if (changed) updated++
      sessions.set(r.session, changed || sessions.get(r.session) || false)
      saved.set(id, r)
    }
    let changedCoverage = false
    for (const [session, changed] of sessions) {
      const ranges = coverage[session] ?? []
      // 重查旧明细可补齐历史空档，但不能把已有截止时间推到新 Stop 之后。
      const end = changed || !ranges.length ? now : Math.min(now, ranges.at(-1)[1])
      if (end < start) continue
      const merged = addWindow(ranges, start, end)
      if (!isDeepStrictEqual(merged, ranges)) changedCoverage = true
      coverage[session] = merged
    }
    if (write && (inserted || updated || changedCoverage)) save(file, project, saved, coverage)
    return { inserted, updated, unchanged: incoming.size - inserted - updated }
  }
  if (!write || !incoming.size) return update()
  checkRegular(file + '.lock')
  return withFileLock(file + '.lock', update)
}

export function cmdSync(flags, args, cwd) {
  const zh = chineseText(flags)
  const allowed = ['tool', 'db', 'session', 'days', 'scope', 'write', 'json', 'locale']
  const { db, session, write = false } = flags
  const days = Number(flags.days ?? 7)
  // 省略数据库时仅读已同步的项目快照，绝不猜测用户数据库路径。
  const snapshotOnly = db === undefined && !write && session === undefined
  if (args.length || Object.entries(flags).some(([k, v]) => v !== false && v !== undefined && !allowed.includes(k)) ||
      flags.tool !== 'zcode' || (flags.scope !== undefined && flags.scope !== 'project') || typeof write !== 'boolean' ||
      (!snapshotOnly && (typeof db !== 'string' || !db.trim() || /^(?:[a-z][a-z0-9+.-]*:|[\\/]{2})|[\x00-\x1f]/i.test(db))) ||
      (session !== undefined && (typeof session !== 'string' || !session.trim() || /[\x00-\x1f]/.test(session))) ||
      !/^\d+$/.test(flags.days ?? '7') || !Number.isInteger(days) || days < 1 || days > 3650) {
    die('usage: nebis sync --tool zcode --db <local-file> [--session <root-id>] [--days 1..3650] [--write] [--scope project] [--json]', 2)
  }
  const root = findProjectRoot(cwd)
  if (!root) die(zh ? '请在项目目录内运行同步' : 'sync requires a project directory', 2)
  const warnings = new Set()
  const now = Date.now()
  if (snapshotOnly) {
    const snapshot = readSynced('project', cwd, { days, now })
    const sessions = new Set(snapshot.rows.map((r) => r.session)).size
    const requests = snapshot.rows.length
    return out({ scope: 'project', tool: 'zcode', days, write: false, sessions, requests, inserted: 0, updated: 0,
      unchanged: requests, snapshotOnly: true, warnings: snapshot.warnings }, flags.json,
      zh ? `项目快照 ${sessions} 个会话，${requests} 个请求。指定 --db 预览导入。` :
        `Stored snapshot: ${sessions} sessions, ${requests} requests. Pass --db to preview an import.`)
  }
  let incoming
  try {
    const source = sqliteUsage(path.resolve(cwd, db), root, session, now - days * day, now)
    if (!source) die(zh ? '当前项目中没有匹配的根会话' : 'no matching root session in this project', 2)
    incoming = normalize(source, cwd, warnings)
  } catch {
    die(zh ? '无法只读查询本地 ZCode 用量，请检查 SQLite 和数据库结构' : 'could not read local ZCode usage, check SQLite and the database schema', 2)
  }
  let changes
  try {
    changes = merge(cwd, incoming, write, now - days * day, now)
  } catch {
    die(zh ? '无法校验或安全更新项目同步记录' : 'could not verify or safely update project sync data', 1)
  }
  const sessions = new Set([...incoming.values()].map((r) => r.session)).size
  const report = { scope: 'project', tool: 'zcode', days, write, sessions, requests: incoming.size, ...changes,
    warnings: [...warnings].map((key) => messages[key][0]) }
  const { inserted, updated, unchanged } = changes
  const title = zh
    ? `ZCode ${write ? '已同步' : '预览'}最近 ${days} 天，${sessions} 个根会话，${incoming.size} 个请求，新增 ${inserted}，更新 ${updated}，未变 ${unchanged}`
    : `ZCode ${write ? 'synced' : 'preview'} (${days} days), ${sessions} root sessions, ${incoming.size} requests, ${inserted} new, ${updated} updated, ${unchanged} unchanged`
  out(report, flags.json, [title, ...[...warnings].map((key) => messages[key][zh ? 1 : 0])].join('\n'))
}
