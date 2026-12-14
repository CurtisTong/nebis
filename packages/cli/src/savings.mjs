import { quoteUnits } from './cost.mjs'
import { compareImpact, quantile, stability } from './impact.mjs'
import { sha256 } from './util.mjs'

const round = (n) => Number(n.toPrecision(14)) || 0
const both = (p) => p.baseline.passed && p.candidate.passed

// 实际总量包含所有双通过轮。敏感性按独立任务等权，每项取轮内中位数。
function distribution(pairs, delta, overhead) {
  const groups = new Map()
  for (const pair of pairs) {
    const id = sha256(pair.taskId.trim()).slice(0, 16)
    if (!groups.has(id)) groups.set(id, [])
    groups.get(id).push(delta(pair))
  }
  const items = [...groups].map(([id, values]) => ({ id, saved: round(quantile(values.sort((a, b) => a - b), 0.5)) }))
    .sort((a, b) => a.saved - b.saved || a.id.localeCompare(b.id))
  const values = items.map((item) => item.saved)
  const stats = stability(values, round)
  const best = items.at(-1) ?? null
  const positive = values.reduce((sum, n) => sum + Math.max(n, 0), 0)
  const net = stats.tasks ? round(stats.taskWeightedSaved - overhead) : null
  const withoutBestNet = stats.withoutBestTask === null ? null : round(stats.withoutBestTask - overhead)
  return { ...stats, best, worst: items[0] ?? null, bestShare: positive ? round(best.saved / positive) : null,
    taskWeightedNet: net, withoutBestNet, signFlip: withoutBestNet === null ? null : net > 0 && withoutBestNet < 0 }
}

export function pricePairs({ pairs, overhead }, prices) {
  const unknown = (reason) => ({ status: 'unknown', reason, netSaved: null, basis: prices.basis })
  const valid = pairs.filter(both)
  if (!valid.length) return unknown('noDoublePass')
  const quotes = new Map()
  const versions = new Set()
  const currencies = new Set()
  const billable = valid.flatMap((p) => [p.baseline, p.candidate])
  if (overhead.tokens || overhead.billing) billable.push(overhead)
  for (const row of billable) {
    const quote = quoteUnits({ ts: row.billing?.ts, billing: row.billing }, prices)
    if (!quote.priced) return unknown(quote.reason)
    currencies.add(quote.currency)
    versions.add(`${row.billing.provider}/${row.billing.model}@${quote.effectiveFrom}`)
    quotes.set(row, quote.units)
  }
  if (currencies.size !== 1) return unknown('mixedCurrencies')
  const total = (key) => valid.reduce((sum, p) => sum + quotes.get(p[key]), 0n)
  const baseline = total('baseline')
  const candidate = total('candidate')
  const maintenance = quotes.get(overhead) ?? 0n
  const stats = distribution(valid, (p) => prices.amount(quotes.get(p.baseline) - quotes.get(p.candidate)), prices.amount(maintenance))
  return { status: 'priced', basis: prices.basis, currency: [...currencies][0], versions: [...versions].sort(),
    baseline: prices.amount(baseline), candidate: prices.amount(candidate), overhead: prices.amount(maintenance),
    grossSaved: prices.amount(baseline - candidate), netSaved: prices.amount(baseline - candidate - maintenance),
    medianSaved: stats.p50, ...stats }
}

export function tokenSensitivity(data) {
  return distribution(data.pairs.filter(both), (p) => p.baseline.tokens - p.candidate.tokens, data.overhead.tokens)
}

export function savings(data, prices, impact = compareImpact(data)) {
  const valid = data.pairs.filter(both)
  function metric(key) {
    return { ...impact[key], ...distribution(valid, (p) => p.baseline[key] - p.candidate[key], data.overhead[key] ?? 0) }
  }
  const result = { source: data.source, status: impact.status, tasks: new Set(data.pairs.map((p) => p.taskId.trim())).size,
    pairs: impact.pairs, quality: impact.quality, tokens: { ...impact.tokens, ...(impact.sensitivity ?? tokenSensitivity(data)) }, humanMinutes: metric('humanMinutes'),
    corrections: metric('corrections'), money: pricePairs(data, prices), knowledge: impact.breakdown?.byKnowledge.single ?? [],
    warnings: [...impact.warnings] }
  for (const key of ['tokens', 'humanMinutes', 'corrections', 'money']) {
    if (result[key].signFlip) result.warnings.push(`${key}: removing the best task reverses net savings.`)
  }
  if (result.money.status === 'unknown') result.warnings.push(`Unpriced comparison: ${result.money.reason}.`)
  return result
}
