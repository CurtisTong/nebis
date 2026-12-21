import fs from 'node:fs'
import path from 'node:path'
import { die, loadConfig, out, resolvedScope } from './cli-core.mjs'
import { chineseText } from './locale.mjs'
import { isFixture } from './lifecycle.mjs'
import { exposureKey } from './exposure-key.mjs'
import { reflectionWindow } from './reflection-usage.mjs'
import { readSynced } from './sync.mjs'
import { origin, projectOf } from './observations.mjs'
import { billingOf } from './record.mjs'
import { assertDays } from './report.mjs'
import { discoverProjectRoot } from './scope.mjs'
import { layout, readQueueSince } from './store.mjs'

const counters = ['input', 'cacheRead', 'cacheWrite', 'output']
const example = { basis: 'scenario', prices: [
  { provider: 'demo', model: 'm1', effectiveFrom: '2026-01-01', currency: 'USD', input: 2, cacheRead: 0.2, cacheWrite: 2.5, output: 8 },
  { provider: 'demo', model: 'm1', effectiveFrom: '2026-02-01', currency: 'USD', input: 1.5, cacheRead: 0.15, cacheWrite: 2, output: 7 },
] }

class PriceError extends Error {}

function validDate(value) {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) &&
    Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value
}

function validId(value) {
  return typeof value === 'string' && /^[a-z0-9][a-z0-9._:/@+$-]{0,159}$/i.test(value) &&
    !/^(?:unknown$|sk-|gh[pousr]_|github_pat_|AIza|AKIA|ASIA|Bearer\b|glpat-|xox[baprs]-)|\/\/|\.\./i.test(value)
}

const modelKey = ({ provider, model }) => JSON.stringify([provider, model])

export function loadPrices(scope, cwd, pricesFile) {
  if (pricesFile !== undefined && (typeof pricesFile !== 'string' || !pricesFile.trim() || /^(?:[a-z]+:)?[\\/]{2}/i.test(pricesFile))) {
    throw new PriceError('prices must be a local JSON file')
  }
  const file = pricesFile === undefined ? path.join(layout(scope, { cwd }).root, 'prices.json') : path.resolve(cwd, pricesFile)
  const table = new Map()
  table.basis = 'estimate'
  let text
  try {
    if (fs.statSync(file).isFile()) text = fs.readFileSync(file, 'utf8')
  } catch (error) {
    if (pricesFile === undefined && error.code === 'ENOENT') return table
    throw new PriceError('could not read the local prices file')
  }
  if (text === undefined) throw new PriceError('prices must be a regular file')
  let data
  try { data = JSON.parse(text) } catch { throw new PriceError('prices must be valid JSON') }
  if (!Array.isArray(data?.prices) || Object.keys(data).some((key) => !['basis', 'prices'].includes(key)) ||
      (data.basis !== undefined && !['scenario', 'estimate'].includes(data.basis))) throw new PriceError('expected a prices array and optional basis (estimate or scenario)')
  table.basis = data.basis ?? 'estimate'
  for (const [i, rate] of data.prices.entries()) {
    if (!validId(rate?.provider) || !validId(rate.model) || !validDate(rate.effectiveFrom) ||
        typeof rate.currency !== 'string' || !/^[A-Z]{3}$/.test(rate.currency) || Object.keys(rate).length !== 8 ||
        !counters.every((key) => Number.isFinite(rate[key]) && rate[key] >= 0 && rate[key] <= Number.MAX_SAFE_INTEGER)) {
      throw new PriceError(`invalid prices[${i}]: use exact provider, model, UTC effectiveFrom (YYYY-MM-DD), currency and four non-negative rates per million`)
    }
    const key = modelKey(rate)
    if (!table.has(key)) table.set(key, [])
    const versions = table.get(key)
    if (versions.some((v) => v.effectiveFrom === rate.effectiveFrom)) throw new PriceError(`duplicate price version at prices[${i}]`)
    versions.push(rate)
  }
  // JSON.parse 会静默覆盖同名键。固定的扁平格式允许按成员数检测重复键。
  if ((text.match(/"(?:[^"\\]|\\.)*"\s*:/g) ?? []).length !== Object.keys(data).length + 8 * data.prices.length) {
    throw new PriceError('duplicate field in prices file')
  }
  for (const versions of table.values()) versions.sort((a, b) => b.effectiveFrom.localeCompare(a.effectiveFrom))
  // 按全表最细的小数位转成整数，计入每百万的 6 位。累加后才转为 JSON 数字。
  let scale = 0
  for (const rate of data.prices) {
    for (const key of counters) {
      const [mantissa, exponent = '0'] = String(rate[key]).split('e')
      const [whole, fraction = ''] = mantissa.split('.')
      const places = fraction.length - Number(exponent)
      scale = Math.max(scale, places)
      rate[key] = { digits: BigInt(whole + fraction), places }
    }
  }
  for (const rate of data.prices) {
    for (const key of counters) rate[key] = rate[key].digits * 10n ** BigInt(scale - rate[key].places)
  }
  table.amount = (units) => Number(`${units}e-${scale + 6}`)
  return table
}

const unknown = (reason) => ({ priced: false, reason, amount: null })

export function quoteUnits({ ts, billing }, prices) {
  billing = billingOf(billing)
  if (!billing) return unknown('incompleteBilling')
  if (typeof ts !== 'string' || !validDate(ts.slice(0, 10)) || !Number.isFinite(Date.parse(ts)) ||
      (ts.length !== 10 && !/^.{10}T.*(?:Z|[+-]\d\d:\d\d)$/.test(ts))) return unknown('invalidDate')
  const day = new Date(ts).toISOString().slice(0, 10)
  const rate = prices.get(modelKey(billing))?.find((version) => version.effectiveFrom <= day)
  if (!rate) return unknown('missingPrice')
  const units = counters.reduce((sum, key) => sum + rate[key] * BigInt(billing[key]), 0n)
  if (units && prices.amount(units) === 0) return unknown('amountOutOfRange')
  return { priced: true, currency: rate.currency, units, effectiveFrom: rate.effectiveFrom }
}

// 配对数据与宿主记录共用单条计价。来源和重复请求由各自的调用方判定。
export function priceRow(row, prices) {
  const { units, ...quote } = quoteUnits(row, prices)
  return quote.priced ? { ...quote, amount: prices.amount(units) } : quote
}

export const syncWarning = 'ZCode usage is missing from the synced requests. Subtotals are partial. Run nebis sync --tool zcode --db <path> --write for the reporting window.'

// 同会话的累计快照与逐请求记录不能相加。先核对全会话，再按模型过滤。
function observations(rows, scope, project, start, now, tool, model, synced, usage) {
  const sessions = new Map()
  for (const row of synced.rows) {
    if (tool && tool !== row.tool) continue
    const key = `sync:${row.session}`
    if (!sessions.has(key)) sessions.set(key, { requests: new Map(), coverage: synced.coverage?.[row.session] ?? [] })
    const session = sessions.get(key)
    session.requests.set(row.requestId, { row, duplicates: 0, selected: !model || row.model === model })
  }
  for (const row of rows) {
    if (isFixture(row) || (row?.scope && row.scope !== scope) || (tool && row?.tool !== tool) || !origin(row, project)) continue
    const time = Date.parse(row.ts)
    if (!Number.isFinite(time) || time < start || time > now) continue
    const hasUsage = row.billing || row.tokens?.in || row.tokens?.out || row.requestId
    const signal = !hasUsage && row.tool === 'zcode' && row.source === 'native-hook' && row.outcome === 'partial' && row.signals.length
    const imported = synced.rows.length && row.tool === 'zcode' && sessions.get(`sync:${exposureKey('zcode', row.session, project)?.session}`)
    if (imported) {
      if (signal || (!hasUsage && row.outcome === 'aborted')) continue
      // 已知请求按 ID 核对。匿名 Stop 可能是累计值，不能把未覆盖的快照再累加到明细。
      if (row.requestId ? imported.requests.has(row.requestId) : imported.coverage.some(([from, to]) => from <= time && time <= to)) {
        if (hasUsage) usage.replacedSnapshots++
      } else {
        const id = `gap:${row.requestId ?? time}`
        const prior = imported.requests.get(id)
        if (prior) prior.duplicates++
        else imported.requests.set(id, { row, duplicates: 0, incompleteSync: true,
          selected: !model || !row.billing?.model || row.billing.model === model })
      }
      continue
    }
    const key = JSON.stringify([projectOf(row, project), row.tool, row.session])
    if (!sessions.has(key)) sessions.set(key, { source: row.source, requests: new Map(), mixed: false })
    const session = sessions.get(key)
    // 失败和纠正钩子没有独立的用量。没有 Stop 记录时仍需报告未覆盖的会话。
    if (signal) {
      session.signal = row
      continue
    }
    const request = row.requestId ?? row.billing?.requestId
    if (session.source !== row.source || (request != null && (typeof request !== 'string' || !request.trim()))) session.mixed = true
    // 新插件的逐轮记录可能同毫秒到达。只有旧版 OpenCode 账单沿用时间去重。
    const legacyTurn = row.tool === 'opencode' && row.source === 'plugin' && row.billing
    const id = request ?? (row.usageKind === 'turn' ? Symbol() : legacyTurn ? `turn:${time}` : null)
    const current = session.requests.get(id)
    const selected = !model || row.billing?.model === model
    if (!current) {
      session.requests.set(id, { row, time, selected, duplicates: 0, conflict: false })
      continue
    }
    current.selected ||= selected
    const same = ['provider', 'model', ...counters].every((field) => row.billing?.[field] === current.row.billing?.[field])
    if (!same) current.conflict = true
    else current.duplicates++
    if (time < current.time) Object.assign(current, { row, time })
  }
  for (const { signal, requests } of sessions.values()) {
    if (signal && !requests.size) requests.set(null, { row: signal, selected: !model, duplicates: 0 })
  }
  return sessions.values()
}

export function buildCost(scope, cwd, { days = 7, now = Date.now(), pricesFile, tool, model, rows, synced, onCharge,
  prices = loadPrices(scope, cwd, pricesFile) } = {}) {
  const start = now - days * 86400000
  const window = { days, start: new Date(start).toISOString(), end: new Date(now).toISOString() }
  const warnings = new Set()
  if (!rows && loadConfig(cwd).QUEUE_RETENTION_DAYS < days) warnings.add('Window exceeds queue retention.')
  const records = rows ?? readQueueSince(scope, start, { cwd, onError: () => warnings.add('Unreadable queue data. Coverage may be incomplete.') })
  const project = scope === 'project' ? discoverProjectRoot(cwd) : null
  const coverage = { observed: 0, priced: 0, unpriced: 0, duplicates: 0 }
  const unpriced = {}
  const groups = new Map()
  const totals = new Map()
  const imported = synced ?? (rows ? { rows: [], warnings: [] } : readSynced(scope, cwd, { days, now }))
  for (const message of imported.warnings) warnings.add(message)
  const usage = { syncRequests: 0, childRequests: 0, retryRequests: 0, replacedSnapshots: 0, costs: [] }
  const parts = new Map()
  const fromSync = new Set(imported.rows)
  const reflections = reflectionWindow(scope, cwd, { start, now, tool, model })
  const attempts = reflections.rows.length
  const unknownTokens = reflections.rows.filter((r) => r.tokens === undefined).length
  const knownTokens = reflections.rows.reduce((n, r) => n + (r.tokens ?? 0), 0)
  const auto = reflections.rows.filter((r) => r.mode === 'auto').length
  const outcomes = { started: 0, failed: 0, cancelled: 0, success: 0 }
  const reflection = usage.reflection = { basis: prices.basis, attempts, auto, manual: attempts - auto, outcomes,
    knownTokens: Number.isSafeInteger(knownTokens) ? knownTokens : null, unknownTokens,
    tokens: !unknownTokens && !reflections.incomplete && Number.isSafeInteger(knownTokens) ? knownTokens : null,
    priced: 0, unpriced: 0, costs: [], incomplete: reflections.incomplete }
  if (reflection.incomplete) warnings.add('Incomplete reflection usage history.')
  const maintenance = new Map()
  // 复盘是独立模型请求，和宿主对话分开计量，复用同一份定价和币种汇总。
  const sessions = observations(records, scope, project, start, now, tool, model, imported, usage)
  for (const { requests, mixed, reflecting } of [...sessions, {
    reflecting: true, requests: reflections.rows.map((row) => ({ row, selected: true, duplicates: 0 })),
  }]) {
    const ambiguous = !reflecting && (mixed || (requests.size > 1 && requests.has(null)))
    for (const { row, duplicates, conflict, selected, incompleteSync } of requests.values()) {
      if (!selected) continue
      coverage.observed++
      coverage.duplicates += duplicates
      const quote = incompleteSync ? unknown('incompleteSync') : ambiguous || conflict ? unknown('ambiguousUsage') : quoteUnits(row, prices)
      const sync = fromSync.has(row)
      if (sync) {
        usage.syncRequests++
        if (row.child) usage.childRequests++
        if (row.retry) usage.retryRequests++
      }
      if (reflecting) {
        outcomes[row.outcome]++
        if (quote.priced) {
          reflection.priced++
          maintenance.set(quote.currency, (maintenance.get(quote.currency) ?? 0n) + quote.units)
        } else reflection.unpriced++
      } else onCharge?.(row, quote, prices)
      if (!quote.priced) {
        coverage.unpriced++
        unpriced[quote.reason] = (unpriced[quote.reason] ?? 0) + 1
        continue
      }
      coverage.priced++
      const { provider, model: modelId } = row.billing
      const { currency, effectiveFrom, units } = quote
      const key = JSON.stringify([provider, modelId, effectiveFrom])
      if (!groups.has(key)) groups.set(key, { provider, model: modelId, currency, effectiveFrom, units: 0n, requests: 0,
        tokens: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 } })
      const group = groups.get(key)
      group.requests++
      group.units += units
      for (const field of counters) {
        const count = group.tokens[field]
        if (count === null) continue
        const sum = count + row.billing[field]
        group.tokens[field] = Number.isSafeInteger(sum) ? sum : null
        if (group.tokens[field] === null) warnings.add('Token subtotal exceeds the safe integer range.')
      }
      totals.set(currency, (totals.get(currency) ?? 0n) + units)
      if (!parts.has(currency)) parts.set(currency, { main: 0n, child: 0n, retry: 0n, host: 0n })
      const subtotal = parts.get(currency)
      if (reflecting) subtotal.reflection = (subtotal.reflection ?? 0n) + units
      else subtotal[sync ? (row.child ? 'child' : 'main') : 'host'] += units
      // 重试是主、子代理的子集，不能作为第三种费用相加。
      if (sync && row.retry) subtotal.retry += units
    }
  }
  reflection.costs = [...maintenance].map(([currency, units]) => ({ currency, amount: prices.amount(units) }))
  usage.costs = [...parts].map(([currency, values]) => ({ currency,
    ...Object.fromEntries(Object.entries(values).map(([k, units]) => [k, prices.amount(units)])) }))
  if (unpriced.incompleteSync) warnings.add(syncWarning)
  // 只报条数，不报模型名：未计价的 provider/model 可能是私有路由，报告会外发。
  const unrate = unpriced.missingPrice ?? 0
  if (!prices.size) {
    warnings.add(unrate
      ? `No prices configured: ${unrate} request(s) need one. Run \`nebis cost --examples\` and save the entries as prices.json in the store root.`
      : 'No prices configured. Run `nebis cost --examples` and save the entries as prices.json in the store root.')
  } else if (unrate) {
    warnings.add(`No price for ${unrate} request(s) in prices.json. \`nebis cost --examples\` shows the shape.`)
  }
  const status = !coverage.priced ? 'unknown' : coverage.unpriced || warnings.size ? 'partial' : 'complete'
  const subtotals = [...totals].sort(([a], [b]) => a.localeCompare(b)).map(([currency, units]) => ({ currency, amount: prices.amount(units) }))
  const details = [...groups.values()].map(({ units, ...group }) => ({ ...group, amount: prices.amount(units) }))
  const note = 'Estimates include priced host and reflection calls. Reflection maintenance is counted once. Currencies are separate. Missing usage or prices are unknown.'
  return { scope, window, basis: prices.basis, status, coverage, unpriced, subtotals, usage, groups: details, warnings: [...warnings], note }
}

export function cmdCost(flags, args, cwd) {
  const allowed = flags.examples ? ['examples', 'json'] : ['scope', 'days', 'tool', 'model', 'prices', 'locale', 'json']
  if (args.length || Object.entries(flags).some(([key, value]) => value !== false && value !== undefined && !allowed.includes(key))) {
    die('cost accepts --examples or [--scope] [--days] [--tool] [--model] [--prices] with optional --json', 2)
  }
  if (flags.examples) return out(example, flags.json)
  assertDays(flags.days, 'cost')
  for (const key of ['model', 'tool']) {
    if (flags[key] !== undefined && !validId(flags[key])) die(`cost requires an exact --${key} identifier`, 2)
  }
  try {
    const report = buildCost(resolvedScope(flags, cwd), cwd, {
      days: Number(flags.days ?? 7), pricesFile: flags.prices, tool: flags.tool, model: flags.model,
    })
    const { coverage, status, subtotals, warnings, note } = report
    if (chineseText(flags)) {
      const basis = report.basis === 'scenario' ? '情景费用' : '费用估算'
      const labels = { complete: '已覆盖', partial: '部分覆盖', unknown: '未知' }
      return out(report, false, [
        `${basis} · 近 ${report.window.days} 天 · ${labels[status]} · 可计价 ${coverage.priced}/${coverage.observed}`,
        ...subtotals.map(({ currency, amount }) => `已计价小计 ${currency} ${amount}`),
        ...report.usage.costs.map((r) => `${r.currency} · 宿主 ${r.host} · 同步主代理 ${r.main} · 子代理 ${r.child} · 其中重试 ${r.retry} · 复盘维护 ${r.reflection ?? 0}`),
        ...Object.entries(report.unpriced).map(([reason, count]) => `未计价 ${reason} ${count}`),
        '仅统计有明确用量和价格的宿主与复盘记录。各币种分列，请以供应商账单为准。',
        ...warnings.map((w) => w === syncWarning ? 'ZCode 同步明细未覆盖全部用量，小计仅含已计价部分。请按报告窗口重新执行 nebis sync --tool zcode --db <路径> --write。' :
          w.startsWith('No price') ? '缺少价格，请用 nebis cost --examples 生成模板，存成存储库根目录的 prices.json。' : w),
      ].join('\n'))
    }
    const lines = [`Cost (${report.scope}, last ${report.window.days}d) · ${report.basis} · ${status} · priced ${coverage.priced}/${coverage.observed}`,
      ...subtotals.map(({ currency, amount }) => `Priced subtotal ${currency} ${amount}`),
      ...report.usage.costs.map((r) => `${r.currency} · host ${r.host} · synced main ${r.main} · child ${r.child} · including retries ${r.retry} · reflection ${r.reflection ?? 0}`),
      ...Object.entries(report.unpriced).map(([reason, count]) => `${reason} ${count}`), ...warnings, note]
    out(report, flags.json, lines.join('\n'))
  } catch (error) {
    if (error instanceof PriceError) die(error.message, 2)
    throw error
  }
}
