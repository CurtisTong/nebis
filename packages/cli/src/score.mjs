const day = 86400000
const minimum = 3
const minDays = 14
const maxDays = 30
const cap = 49
const definitions = [
  ['firstPass', 30, 'higher', '首次通过任务数 / 有首次判定的任务数'],
  ['correction', 20, 'lower', '明确纠正任务数 / 有纠正记录或明确未纠正的任务数'],
  ['recurrence', 20, 'lower', '复发会话数 / 可比新会话数，取单个提案最高复发率'],
  ['costPerSuccess', 15, 'lower', '全部尝试金额 / 明确验收成功的交付数，人工分钟按同一分母另列'],
  ['turns', 10, 'lower', '交互总轮次 / 有轮次记录的任务数'],
  ['maintenance', 5, 'lower', '维护总分钟 / 有维护记录的任务数'],
]
const taskFields = ['startedAt', 'model', 'type', 'tokens', 'turns', 'firstPass', 'corrected', 'failed', 'accepted',
  'currency', 'amount', 'basis', 'humanMinutes', 'maintenanceMinutes', 'purpose']
const known = (v) => typeof v === 'string' && v.trim() !== '' && v !== 'unknown'
const valid = (v) => Number.isFinite(v) && v >= 0 && v <= Number.MAX_SAFE_INTEGER
const count = (v) => Number.isSafeInteger(v) && v >= 0
const flag = (v) => typeof v === 'boolean'
const round = (v) => Number(v.toPrecision(12))
const ratio = (n, d) => valid(n) && d > 0 ? round(n / d) : null

function measure(rows, field, check = flag) {
  const values = rows.map((row) => row[field]).filter(check)
  const total = values.reduce((sum, v) => sum + Number(v), 0)
  const numerator = values.length && valid(total) ? round(total) : null
  return { numerator, denominator: values.length, missing: rows.length - values.length, value: ratio(numerator, values.length) }
}

function cost(rows, basis, reflection) {
  const currencies = new Set(rows.map((r) => r.currency).filter((v) => typeof v === 'string' && /^[A-Z]{3}$/.test(v)))
  for (const charge of reflection?.costs ?? []) currencies.add(charge.currency)
  const currency = currencies.size === 1 ? [...currencies][0] : null
  const priced = (r) => currency !== null && r.currency === currency && valid(r.amount) && basis === 'estimate' &&
    (r.basis === undefined || r.basis === 'estimate')
  const incomplete = reflection?.incomplete || (reflection?.attempts && (reflection.priced !== reflection.attempts ||
    reflection.costs.length !== 1 || !valid(reflection.costs[0].amount)))
  const missing = Number(Boolean(incomplete)) + rows.filter((r) => !flag(r.accepted) || !valid(r.humanMinutes) || !priced(r)).length
  const pricedTasks = rows.filter(priced).length
  const denominator = rows.filter((r) => r.accepted === true && (r.purpose ?? 'delivery') === 'delivery').length
  const base = pricedTasks === rows.length ? measure(rows, 'amount', valid).numerator : null
  const numerator = base === null || incomplete ? null : round(base + (reflection?.costs[0]?.amount ?? 0))
  const humanMinutes = measure(rows, 'humanMinutes', valid)
  const unknownAcceptance = rows.filter((r) => !flag(r.accepted)).length
  const humanMinutesPerSuccess = humanMinutes.missing || unknownAcceptance ? null : ratio(humanMinutes.numerator, denominator)
  return {
    currency, numerator, denominator, missing, pricedTasks, unknownAcceptance, missingHumanMinutes: humanMinutes.missing,
    humanMinutesPerSuccess, value: unknownAcceptance ? null : ratio(numerator, denominator),
  }
}

// 同一提案跨期返回的是生效后的累计快照，不能把上期会话再计一次。
function snapshots(rows) {
  const map = new Map()
  let missing = 0
  for (const row of rows) {
    const { sessions, matchedSessions } = row?.after ?? {}
    if (!known(row?.proposalId) || !count(sessions) || !count(matchedSessions) || matchedSessions > sessions ||
        !sessions || row.status !== (matchedSessions ? 'observed' : 'not-observed')) {
      missing++
      continue
    }
    const prior = map.get(row.proposalId)
    if (prior && (prior.sessions !== sessions || prior.matchedSessions !== matchedSessions)) missing++
    map.set(row.proposalId, { sessions, matchedSessions })
  }
  return { map, missing }
}

function recurrenceRate({ map, missing }, previous = new Map()) {
  // 没有跨提案的会话标识，分母不能相加。保留最差一项，相同复发率取较小分母。
  let worst = null
  let undersampled = 0
  for (const [id, after] of map) {
    const prior = previous.get(id)
    const denominator = after.sessions - (prior?.sessions ?? 0)
    const numerator = after.matchedSessions - (prior?.matchedSessions ?? 0)
    if (denominator <= 0 || numerator < 0 || numerator > denominator) {
      missing++
      continue
    }
    if (denominator < minimum) undersampled++
    const value = ratio(numerator, denominator)
    if (!worst || value > worst.value || (value === worst.value && denominator < worst.denominator)) {
      worst = { numerator, denominator, value }
    }
  }
  return { ...(worst ?? { numerator: null, denominator: 0, value: null }), missing, undersampled, proposals: map.size }
}

function measurements(rows, recurrence, basis, reflection) {
  return {
    firstPass: measure(rows, 'firstPass'), correction: measure(rows, 'corrected'), recurrence,
    costPerSuccess: cost(rows, basis, reflection), turns: measure(rows, 'turns', (v) => count(v) && v > 0),
    maintenance: measure(rows, 'maintenanceMinutes', valid),
  }
}

function compare([id, weight, direction, formula], current, previous) {
  const comparable = id !== 'costPerSuccess' || (current.currency === previous.currency &&
    current.humanMinutesPerSuccess !== null && previous.humanMinutesPerSuccess !== null)
  const complete = comparable && [current, previous].every((v) => v.value !== null && !v.missing && !v.undersampled && v.denominator >= minimum)
  const delta = complete ? round(current.value - previous.value) : null
  const change = delta === null ? null : delta === 0 ? 0 : (direction === 'higher' ? delta : -delta) / Math.max(current.value, previous.value)
  const score = change === null ? null : round(50 + 50 * change)
  const status = change === null ? 'insufficient-data' : change < 0 ? 'regressed' : change > 0 ? 'improved' : 'unchanged'
  return { id, weight, direction, formula, current, previous, delta, score, status }
}

function coverageOf(rows) {
  const times = rows.map((r) => known(r.startedAt) ? Date.parse(r.startedAt) : NaN).filter(Number.isFinite)
  const dates = new Set(times.map((ms) => Math.floor(ms / day)))
  const first = times.reduce((a, b) => Math.min(a, b), Infinity)
  const last = times.reduce((a, b) => Math.max(a, b), -Infinity)
  const models = rows.map((r) => r.model).filter((model) => known(model) && model !== 'mixed')
  return {
    independentTasks: rows.length, coveredDays: dates.size,
    spanDays: times.length ? Math.floor(last / day) - Math.floor(first / day) + 1 : null,
    first: times.length ? first : null, last: times.length ? last : null, missingDates: rows.length - times.length,
    models: new Set(models).size, missingModels: rows.length - models.length, types: new Set(rows.map((r) => r.type).filter(known)).size,
    acceptance: measure(rows, 'accepted'), failures: measure(rows, 'failed'), tokens: measure(rows, 'tokens', count),
  }
}

export function efficiencyScore(tasks, previousTasks, {
  recurrence = [], previousRecurrence = [], reflection, previousReflection, days, projects = 1, basis = 'estimate',
} = {}) {
  const pending = new Set()
  const warnings = new Set()
  function need(code, reason) {
    pending.add(code)
    warnings.add(reason)
  }
  function unique(rows, previousIds) {
    const seen = new Map()
    for (const row of rows) {
      const prior = seen.get(row?.id)
      if (!known(row?.id) || previousIds?.has(row.id) || (prior && taskFields.some((key) => prior[key] !== row[key]))) {
        need('taskIds', '请补全任务 ID，并排除跨期重复或相互冲突的任务。')
      } else if (!prior) seen.set(row.id, row)
    }
    return seen
  }
  const earlierTasks = unique(previousTasks)
  const old = [...earlierTasks.values()]
  const now = [...unique(tasks, earlierTasks).values()]
  const previous = coverageOf(old)
  const current = coverageOf(now)
  const all = coverageOf([...old, ...now])
  const width = days * day
  // 输入没有窗口起点，只能校验是否存在可容纳两组时间戳的相邻等长窗口。
  if (!count(days) || !days || all.missingDates || previous.last === null || current.first === null || previous.last >= current.first ||
      previous.last - previous.first >= width || current.last - current.first >= width || all.last - all.first >= 2 * width) {
    need('windows', '请提供两个相邻等长窗口及完整、互不交错的任务时间。')
  }
  if (all.coveredDays < minDays || all.spanDays > maxDays) need('observation', '两期合计需覆盖至少 14 个 UTC 日期，跨度不超过 30 天。')
  if (!count(projects) || !projects) need('projects', '请补充观测项目数。')
  if (!all.models || all.missingModels) need('models', '请补充各任务的明确模型。')
  if (all.failures.missing) need('failed', '请补充任务失败信号。')
  const earlier = snapshots(previousRecurrence)
  const a = measurements(now, recurrenceRate(snapshots(recurrence), earlier.map), basis, reflection)
  const b = measurements(old, recurrenceRate(earlier), basis, previousReflection)
  const metrics = definitions.map((def) => compare(def, a[def[0]], b[def[0]]))
  for (const metric of metrics) {
    if (metric.score === null) need(metric.id, `${metric.id} 缺少可比数据或任一期分母不足 ${minimum}。`)
  }
  if (basis !== 'estimate') warnings.add('仅估算价可评分，情景价不参与。')
  if (a.costPerSuccess.unknownAcceptance || b.costPerSuccess.unknownAcceptance) need('accepted', '请补充缺失的验收结果。')
  if (a.costPerSuccess.missingHumanMinutes || b.costPerSuccess.missingHumanMinutes) need('humanMinutes', '请补充所有尝试的人工分钟。')
  if (!a.costPerSuccess.currency || a.costPerSuccess.currency !== b.costPerSuccess.currency ||
      a.costPerSuccess.pricedTasks + b.costPerSuccess.pricedTasks < all.independentTasks) {
    need('pricing', '两期需有同一币种的完整估算金额。')
  }
  const regressions = metrics.filter((m) => m.status === 'regressed').map((m) => m.id)
  const ready = !pending.size
  if (ready) {
    if (current.failures.value > previous.failures.value) regressions.push('failed')
    if (current.acceptance.value < previous.acceptance.value) regressions.push('accepted')
    if (a.costPerSuccess.humanMinutesPerSuccess > b.costPerSuccess.humanMinutesPerSuccess) regressions.push('humanMinutesPerSuccess')
  }
  const weighted = ready ? round(metrics.reduce((sum, m) => sum + m.score * m.weight / 100, 0)) : null
  const score = ready && regressions.length ? Math.min(cap, weighted) : weighted
  const status = !ready ? 'insufficient-data' : regressions.length ? 'regressed' : score > 50 ? 'improved' : 'unchanged'
  return {
    score, status, metrics, regressions, basis,
    coverage: { days, projects, ...all, current, previous, ready, pending: [...pending] }, warnings: [...warnings],
    policy: { minimumDenominator: minimum, minDays, maxDays, regressionCap: cap, configurable: ['days', 'projects', 'basis'] },
    note: '单项为 50 加 50 乘有利方向差值除以两期较大值，均为零时持平。按固定百分比加权，不补零、不重分权重。任一项退化、失败率上升、验收率下降或每成功任务人工分钟增加时总分封顶 49。仅统计去重任务，复发取累计新增会话。项目数由调用方提供，权重和门槛固定。观测完整不代表达标或因果关系。',
  }
}
