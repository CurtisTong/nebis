import { stability } from './impact.mjs'

const arms = ['baseline', 'candidate']
const scope = ['userId', 'weekStart', 'host', 'project', 'model', 'acceptance']
const outcomes = ['firstPassed', 'passed', 'recurred']
const costs = ['humanMinutes', 'paid', 'tokens']
const thresholds = {
  minTasks: 3, responseRate: 1, firstPassDelta: 0, recurrenceReduction: 0.3,
  interventionReduction: 0.2, maintenanceMinutes: 5, netAbove: 0,
  onboardingRate: 0.95, remindersPerDay: 1, recoverableRate: 1,
}

export function pilotExample() {
  const common = { userId: 'u1', weekStart: '2026-12-14', host: 'dsh', project: 'p1', model: 'm1',
    acceptance: 'check', contaminated: false, passed: true, currency: 'USD' }
  return {
    source: 'example',
    overhead: { maintenanceMinutes: 2, extraReworkMinutes: 1, paid: 0.1, currency: 'USD', tokens: 100 },
    pairs: [{
      taskId: 'example-1', newTask: true, applicable: true,
      baseline: { ...common, strategy: 'old', sessionId: 'a1', firstPassed: false, recurred: true, humanMinutes: 10, paid: 1, tokens: 1000 },
      candidate: { ...common, strategy: 'new', sessionId: 'b1', firstPassed: true, recurred: false, humanMinutes: 6, paid: 0.8, tokens: 800 },
    }],
    audit: {
      onboarding: { recorded: 19, failed: 0, skipped: 1, noEvent: 1 },
      reminders: [1, 0, 0, 0, 1, 0, 0],
      autoChanges: [{ sourceId: 's1', beforeVersion: 'v1', afterVersion: 'v2', result: 'applied', restoredVersion: 'v1' }],
    },
  }
}

function invalid(message) {
  throw Object.assign(new Error(`pilot ${message}`), { code: 2 })
}

function fields(row, label, required, optional = []) {
  if (!row || typeof row !== 'object' || Array.isArray(row) || required.some((key) => !Object.hasOwn(row, key)) ||
      Object.keys(row).some((key) => !required.includes(key) && !optional.includes(key))) {
    invalid(`${label} requires ${required.join(', ') || 'an object'}${optional.length ? `; optional fields: ${optional.join(', ')}` : ''}`)
  }
}

function identifier(value, label) {
  if (typeof value !== 'string' || !value || value.trim() !== value || /[\x00-\x1f\x7f]/.test(value)) invalid(`invalid ${label}`)
}

function count(value, label) {
  if (!Number.isSafeInteger(value) || value < 0) invalid(`${label} must be a non-negative integer`)
  return value
}

// 分钟与实付金额用十进制定点整数累加，避免恰好抵消的开销被判成正收益。
const scale = 1e9
function units(value, key) {
  if (value == null) return null
  if (key === 'tokens') return count(value, key)
  if (!Number.isFinite(value) || value < 0) invalid(`${key} must be a non-negative number`)
  const n = Math.round(value * scale)
  if (!Number.isSafeInteger(n) || n < 0 || n / scale !== value) invalid(`invalid ${key} (up to 9 decimal places)`)
  return n
}

function validate(input) {
  fields(input, 'input', ['source', 'pairs', 'overhead'], ['audit'])
  const { source, pairs, overhead } = input
  if (!['real', 'example'].includes(source)) invalid('source must be real or example')
  if (!Array.isArray(pairs) || !pairs.length) invalid('pairs must be a non-empty array')
  fields(overhead, 'overhead', [], ['maintenanceMinutes', 'extraReworkMinutes', 'tokens', 'paid', 'currency'])
  const tasks = new Set()
  const sessions = new Set()
  let currency = null
  function checkCurrency(row) {
    if (row.currency == null && row.paid == null) return
    if (typeof row.currency !== 'string' || !/^[A-Z]{3}$/.test(row.currency) || (currency && currency !== row.currency)) {
      invalid('paid requires a single three-letter currency across the batch')
    }
    currency = row.currency
  }
  checkCurrency(overhead)
  for (const [index, pair] of pairs.entries()) {
    const label = `pairs[${index}]`
    fields(pair, label, ['taskId', 'newTask', 'applicable', ...arms])
    identifier(pair.taskId, `${label}.taskId`)
    if (pair.newTask !== true || tasks.has(pair.taskId)) invalid(`${label} requires an independent newTask and unique taskId`)
    tasks.add(pair.taskId)
    if (typeof pair.applicable !== 'boolean') invalid(`${label}.applicable must be boolean`)
    for (const arm of arms) {
      const row = pair[arm]
      const name = `${label}.${arm}`
      fields(row, name, [...scope, 'strategy', 'sessionId', 'contaminated'], [...outcomes, ...costs, 'currency'])
      for (const key of [...scope, 'strategy', 'sessionId']) identifier(row[key], `${name}.${key}`)
      if (row.contaminated !== false || sessions.has(row.sessionId)) invalid(`${name} requires a unique sessionId and contaminated=false`)
      sessions.add(row.sessionId)
      for (const key of scope) {
        if (row[key] !== pairs[0].baseline[key]) invalid(`${name}.${key} must match across the batch`)
      }
      if (row.strategy !== pairs[0][arm].strategy || (arm === 'candidate' && row.strategy === pair.baseline.strategy)) {
        invalid(`${name}.strategy must be constant within each arm and different between arms`)
      }
      for (const key of outcomes) {
        if (row[key] != null && typeof row[key] !== 'boolean') invalid(`${name}.${key} must be boolean or null`)
      }
      if (!pair.applicable && row.recurred) invalid(`${name}.recurred requires an applicable task`)
      checkCurrency(row)
    }
  }
  const { weekStart } = pairs[0].baseline
  const start = new Date(weekStart)
  if (!/^\d{4}-\d{2}-\d{2}$/.test(weekStart) || start.getUTCDay() !== 1 || start.toISOString().slice(0, 10) !== weekStart) {
    invalid('weekStart must be a Monday (YYYY-MM-DD)')
  }
  return currency
}

const ratio = (n, total) => total ? n / total : null
const bothKnown = (pair, key) => arms.every((arm) => pair[arm][key] != null)
const bothPassed = (pair) => pair.baseline.passed && pair.candidate.passed

// 清单中的每对任务都要求两组反馈。对比只用共同应答，单组应答率保留各自的分母。
function feedback(pairs, key) {
  const common = pairs.filter((p) => bothKnown(p, key))
  function group(arm) {
    const known = pairs.filter((p) => p[arm][key] != null).length
    const positive = pairs.filter((p) => p[arm][key]).length
    return { known, missing: pairs.length - known, responseRate: ratio(known, pairs.length),
      [key === 'recurred' ? 'recurred' : 'passed']: positive, rate: ratio(positive, known) }
  }
  const before = common.filter((p) => p.baseline[key]).length
  const after = common.filter((p) => p.candidate[key]).length
  return { eligible: pairs.length, paired: common.length, baseline: group('baseline'), candidate: group('candidate'),
    delta: ratio(after - before, common.length), ...(key === 'recurred' ? { relativeReduction: ratio(before - after, before) } : {}) }
}

function metric(pairs, accepted, key, overhead) {
  const amount = (n) => n == null ? null : key === 'tokens' ? n : n / scale
  const sum = (rows, arm) => {
    const total = rows.reduce((n, p) => n + (units(p[arm][key], key) ?? 0), 0)
    if (!Number.isSafeInteger(total + (arm === 'candidate' ? overhead ?? 0 : 0))) invalid(`${key} total exceeds the safe numeric range`)
    return total
  }
  function allRuns(arm) {
    const known = pairs.filter((p) => p[arm][key] != null).length
    const total = sum(pairs, arm)
    return { known, missing: pairs.length - known, subtotal: known ? amount(total) : null }
  }
  const measured = accepted.filter((p) => bothKnown(p, key))
  const complete = measured.length > 0 && measured.length === accepted.length
  const before = complete ? sum(measured, 'baseline') : null
  const after = complete ? sum(measured, 'candidate') : null
  // 每个任务仅有一对实测，按当前指标独立选最佳，删去后仍扣整批开销。
  const { taskWeightedSaved, withoutBestTask } = stability(complete ? measured.map((p) =>
    units(p.baseline[key], key) - units(p.candidate[key], key)) : [], (n) => n)
  const net = (gross) => gross == null || overhead == null ? null : amount(gross - overhead)
  const netSaved = net(taskWeightedSaved)
  const withoutBestNet = net(withoutBestTask)
  return {
    tasks: measured.length, missing: accepted.length - measured.length, coverage: ratio(measured.length, accepted.length),
    allRuns: { baseline: allRuns('baseline'), candidate: allRuns('candidate') },
    baseline: amount(before), candidate: amount(after), grossSaved: amount(taskWeightedSaved), overhead: amount(overhead),
    netSaved, withoutBestNet, robust: netSaved == null ? null : netSaved > thresholds.netAbove && withoutBestNet > thresholds.netAbove,
    ...(key === 'humanMinutes' ? { relativeReduction: ratio(taskWeightedSaved, before) } : {}),
  }
}

function assessAudit(audit = {}) {
  fields(audit, 'audit', [], ['onboarding', 'reminders', 'autoChanges'])
  const result = { onboarding: null, reminders: null, autoChanges: null }
  if (audit.onboarding !== undefined) {
    const row = audit.onboarding
    const keys = ['recorded', 'failed', 'skipped', 'noEvent']
    fields(row, 'onboarding', keys)
    for (const key of keys) count(row[key], `onboarding.${key}`)
    const eligible = count(row.recorded + row.failed + row.noEvent, 'onboarding total')
    const rate = ratio(row.recorded, eligible)
    result.onboarding = { ...row, eligible, rate, met: eligible ? rate >= thresholds.onboardingRate : null }
  }
  if (audit.reminders !== undefined) {
    if (!Array.isArray(audit.reminders) || audit.reminders.length !== 7) invalid('reminders requires seven daily counts')
    const daysOverLimit = audit.reminders.filter((n) => count(n, 'reminders') > thresholds.remindersPerDay).length
    result.reminders = { daysOverLimit, met: daysOverLimit === 0 }
  }
  if (audit.autoChanges !== undefined) {
    if (!Array.isArray(audit.autoChanges)) invalid('autoChanges must be an array')
    const recovered = audit.autoChanges.filter((row) => {
      const keys = ['sourceId', 'beforeVersion', 'afterVersion', 'restoredVersion']
      fields(row, 'autoChanges entry', [], [...keys, 'result'])
      for (const key of keys) if (row[key] != null) identifier(row[key], key)
      if (row.result != null && !['applied', 'failed'].includes(row.result)) invalid('invalid autoChanges result')
      return row.sourceId && row.beforeVersion && row.afterVersion && row.beforeVersion !== row.afterVersion &&
        row.result === 'applied' && row.restoredVersion === row.beforeVersion
    }).length
    const total = audit.autoChanges.length
    const rate = ratio(recovered, total)
    result.autoChanges = { total, recovered, rate, met: total ? rate === thresholds.recoverableRate : null }
  }
  return result
}

export function evaluatePilot(input) {
  const currency = validate(input)
  const { source, overhead, pairs } = input
  const firstPass = feedback(pairs, 'firstPassed')
  const acceptance = feedback(pairs, 'passed')
  const recurrence = feedback(pairs.filter((p) => p.applicable), 'recurred')
  const accepted = pairs.filter(bothPassed)
  const coverage = { tasks: pairs.length, sessions: pairs.length * 2, bothPassed: accepted.length,
    firstPass: firstPass.paired, acceptance: acceptance.paired, recurrence: recurrence.paired }
  const regressed = pairs.filter((p) => p.baseline.passed && p.candidate.passed === false).length
  const improved = pairs.filter((p) => p.baseline.passed === false && p.candidate.passed).length
  const regression = regressed > 0 || (firstPass.delta != null && firstPass.delta < thresholds.firstPassDelta)
  const comparable = accepted.length >= thresholds.minTasks && firstPass.paired === pairs.length && acceptance.paired === pairs.length
  const quality = { comparable, regressed, improved, bothPassed: accepted.length,
    bothFailed: acceptance.paired - accepted.length - regressed - improved, nonInferior: regression ? false : comparable ? true : null }

  // humanMinutes 只含任务内解释、纠错和重复操作，另记的维护及额外返工均为整周互斥支出。
  const maintenance = units(overhead.maintenanceMinutes, 'maintenanceMinutes')
  const rework = units(overhead.extraReworkMinutes, 'extraReworkMinutes')
  const batch = maintenance == null || rework == null ? null : count(maintenance + rework, 'overhead minutes')
  const humanMinutes = { ...metric(pairs, accepted, 'humanMinutes', batch),
    maintenanceMinutes: overhead.maintenanceMinutes ?? null, extraReworkMinutes: overhead.extraReworkMinutes ?? null }
  const money = { ...metric(pairs, accepted, 'paid', units(overhead.paid, 'paid')), currency, basis: source === 'real' ? 'paid' : 'example' }
  const tokens = metric(pairs, accepted, 'tokens', units(overhead.tokens, 'tokens'))

  const reasons = []
  if (source === 'example') reasons.push('example')
  if (regressed) reasons.push('acceptanceRegression')
  if (firstPass.delta != null && firstPass.delta < thresholds.firstPassDelta) reasons.push('firstPassRegression')
  if (accepted.length < thresholds.minTasks) reasons.push('tooFewDoublePasses')
  if (firstPass.paired < pairs.length) reasons.push('missingFirstPass')
  if (acceptance.paired < pairs.length) reasons.push('missingAcceptance')
  if (recurrence.paired < thresholds.minTasks) reasons.push('tooFewApplicableResponses')
  if (recurrence.paired < recurrence.eligible) reasons.push('missingRecurrence')
  if (recurrence.relativeReduction == null) reasons.push('noRecurrenceBaseline')
  if (humanMinutes.relativeReduction == null) reasons.push('noInterventionBaseline')
  for (const [key, item] of Object.entries({ humanMinutes, money, tokens })) {
    if (item.netSaved == null) reasons.push(`${key}Unknown`)
  }
  const status = source === 'example' ? 'example' : regression ? 'quality_regression' : reasons.length ? 'insufficient' : 'observed'
  if (recurrence.relativeReduction != null && recurrence.relativeReduction < thresholds.recurrenceReduction) reasons.push('recurrenceTargetMissed')
  if (humanMinutes.relativeReduction != null && humanMinutes.relativeReduction < thresholds.interventionReduction) reasons.push('interventionTargetMissed')
  if (overhead.maintenanceMinutes > thresholds.maintenanceMinutes) reasons.push('maintenanceOverLimit')
  for (const [key, item] of Object.entries({ humanMinutes, money, tokens })) {
    if (item.robust === false) reasons.push(`${key}NotRobust`)
  }
  return { source, status, recommendation: reasons.length ? 'keep_current' : 'consider_candidate', reasons,
    thresholds: { ...thresholds }, coverage, quality, firstPass, acceptance, recurrence, humanMinutes, money, tokens,
    audit: assessAudit(input.audit),
    note: '沿用 impact 的三项独立双通过下限。要求两组完整反馈以避免缺失偏差。试点目标来自路线图第 4 节。三项净收益各自去最佳任务后仍须为正，避免单项主导。仅评估声明的单用户周，示例不构成实测证据。' }
}
