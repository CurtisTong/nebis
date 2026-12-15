import fs from 'node:fs'
import path from 'node:path'
import { taskDirectory } from './boundaries.mjs'
import { billingOf } from './record.mjs'
import { protectStats, withStoreLock } from './store.mjs'
import { sha256, writeJsonAtomic } from './util.mjs'

const modes = ['manual', 'auto']
const outcomes = ['started', 'success', 'failed', 'cancelled', 'skipped']
const only = (obj, keys) => obj && typeof obj === 'object' && !Array.isArray(obj) && Object.keys(obj).every((k) => keys.includes(k))
const validDate = (ts) => typeof ts === 'string' && Number.isFinite(Date.parse(ts)) && new Date(ts).toISOString() === ts
const stat = (file) => fs.lstatSync(file, { throwIfNoEntry: false })

function validate(condition) {
  if (!condition) throw new Error('Invalid reflection usage or conflicting receipt.')
}

function measurement({ mode, outcome, billing, tokens }) {
  validate(modes.includes(mode) && outcomes.includes(outcome))
  if (outcome === 'started' || outcome === 'skipped') validate(billing === undefined && tokens === undefined)
  const row = { mode, outcome }
  if (billing !== undefined) {
    validate(only(billing, ['provider', 'model', 'input', 'output', 'cacheRead', 'cacheWrite', 'inputIncludesCache']))
    const bill = billingOf(billing)
    validate(bill)
    const total = bill.input + bill.output + bill.cacheRead + bill.cacheWrite
    validate(tokens === undefined || tokens === total)
    row.billing = bill
    tokens = total
  }
  if (tokens !== undefined) {
    validate(Number.isSafeInteger(tokens) && tokens >= 0)
    row.tokens = tokens
  }
  return row
}

function readReceipt(file, key) {
  const info = stat(file)
  validate(info?.isFile() && info.nlink === 1 && info.size <= 4096)
  const row = JSON.parse(fs.readFileSync(file, 'utf8'))
  validate(only(row, ['key', 'ts', 'finishedAt', 'mode', 'outcome', 'billing', 'tokens']) && row.key === key && validDate(row.ts))
  validate(row.outcome === 'started' ? row.finishedAt === undefined : validDate(row.finishedAt) && row.finishedAt >= row.ts)
  return { ...row, ...measurement(row) }
}

// 以模型调用为单位，同一回执只能由开始变为终态。重送不会新增任务、触发复盘或重复计费。
export function recordReflectionUsage(scope, cwd, payload, now = Date.now()) {
  validate(only(payload, ['id', 'mode', 'outcome', 'billing', 'tokens']) && typeof payload.id === 'string' &&
    /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(payload.id))
  const key = sha256(payload.id)
  const entry = measurement(payload)
  const ts = new Date(now).toISOString()
  validate(taskDirectory(scope, cwd, 'reflection-usage'))
  return withStoreLock(scope, () => {
    const dir = taskDirectory(scope, cwd, 'reflection-usage')
    const file = path.join(dir, `${key}.json`)
    const previous = stat(file) ? readReceipt(file, key) : null
    if (!previous) validate(entry.outcome === 'started')
    else {
      validate(entry.mode === previous.mode)
      if (entry.outcome === 'started' || previous.outcome !== 'started') {
        validate(entry.outcome === 'started' || JSON.stringify(entry) === JSON.stringify(measurement(previous)))
        return { recorded: true, duplicate: true }
      }
      validate(ts >= previous.ts)
    }
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
    protectStats(path.dirname(dir))
    writeJsonAtomic(file, { key, ts: previous?.ts ?? ts, ...entry, ...(previous && { finishedAt: ts }) })
    return { recorded: true, duplicate: false }
  }, { cwd })
}

// 费用归入发起调用的窗口。历史截止时还没结束的请求只能按用量未知处理。
export function reflectionWindow(scope, cwd, { start, now, tool, model }) {
  const rows = []
  let incomplete = false
  if (tool && tool !== 'deepseek-harness') return { rows, incomplete }
  try {
    const dir = taskDirectory(scope, cwd, 'reflection-usage')
    if (!dir || !stat(dir)) return { rows, incomplete }
    for (const name of fs.readdirSync(dir).sort()) {
      if (!name.endsWith('.json')) continue
      try {
        validate(/^[a-f0-9]{64}\.json$/.test(name))
        const row = readReceipt(path.join(dir, name), name.slice(0, -5))
        if (Date.parse(row.ts) < start || Date.parse(row.ts) > now) continue
        const observed = Date.parse(row.finishedAt) > now ? { ts: row.ts, mode: row.mode, outcome: 'started' } : row
        if (observed.outcome === 'skipped' || (model && observed.billing?.model !== model)) continue
        rows.push(observed)
      } catch { incomplete = true }
    }
  } catch { incomplete = true }
  return { rows, incomplete }
}
