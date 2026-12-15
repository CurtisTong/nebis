import assert from 'node:assert/strict'
import { test } from 'node:test'
import { evaluatePilot, pilotExample } from '../src/pilot.mjs'

function batch(size = 3) {
  const { pairs: [pair], overhead } = pilotExample()
  const pairs = Array.from({ length: size }, (_, i) => ({ ...pair, taskId: `private-task-${i}`,
    baseline: { ...pair.baseline, sessionId: `private-a-${i}` },
    candidate: { ...pair.candidate, sessionId: `private-b-${i}` },
  }))
  return { source: 'real', overhead, pairs }
}

function reject(change) {
  const data = batch()
  change(data, data.pairs[1], data.pairs[1].candidate)
  assert.throws(() => evaluatePilot(data), (error) => {
    assert.equal(error.code, 2)
    assert.doesNotMatch(error.message, /private/)
    return true
  })
}

function keep(data, reason) {
  const report = evaluatePilot(data)
  assert.equal(report.recommendation, 'keep_current')
  assert.ok(report.reasons.includes(reason), JSON.stringify(report.reasons))
  return report
}

test('单用户周按独立双通过任务估计净收益，三项开销分别只扣一次，不改输入或回显标识', () => {
  const data = batch()
  const original = structuredClone(data)
  const report = evaluatePilot(data)
  assert.deepEqual(data, original)
  assert.deepEqual(evaluatePilot({ ...data, pairs: data.pairs.reverse() }), report)
  assert.doesNotMatch(JSON.stringify(report), /private/)
  assert.equal(report.status, 'observed')
  assert.equal(report.recommendation, 'consider_candidate')
  assert.deepEqual(report.reasons, [])
  assert.deepEqual(report.coverage, { tasks: 3, sessions: 6, bothPassed: 3, firstPass: 3, acceptance: 3, recurrence: 3 })
  assert.equal(report.quality.comparable, true)
  assert.equal(report.quality.nonInferior, true)
  assert.equal(report.firstPass.delta, 1)
  assert.equal(report.recurrence.relativeReduction, 1)
  assert.equal(report.humanMinutes.relativeReduction, 0.4)
  assert.equal(report.money.currency, 'USD')
  assert.equal(report.money.basis, 'paid')
  for (const [row, gross, overhead, net, withoutBest] of [
    [report.humanMinutes, 12, 3, 9, 5], [report.money, 0.6, 0.1, 0.5, 0.3], [report.tokens, 600, 100, 500, 300],
  ]) {
    assert.equal(row.grossSaved, gross)
    assert.equal(row.overhead, overhead)
    assert.equal(row.netSaved, net)
    assert.equal(row.withoutBestNet, withoutBest)
    assert.equal(row.robust, true)
  }
})

test('示例可回读，样本充足的示例也不作实测；少于三项独立双通过不推荐', () => {
  const sample = JSON.parse(JSON.stringify(pilotExample()))
  assert.equal(keep(sample, 'example').status, 'example')
  sample.pairs = batch(10).pairs
  assert.equal(keep(sample, 'example').money.basis, 'example')
  assert.equal(pilotExample().pairs.length, 1)
  assert.equal(keep(batch(2), 'tooFewDoublePasses').status, 'insufficient')
  const one = evaluatePilot(batch(1))
  assert.equal(one.tokens.withoutBestNet, null)
})

test('拒绝旧任务、跨组或跨对复用会话、污染、策略未变或中途换策略', () => {
  for (const update of [
    (d, p) => { p.taskId = d.pairs[0].taskId }, (d, p) => { p.newTask = false },
    (d, p) => { p.taskId = ` ${d.pairs[0].taskId} ` }, (d, p) => { p.round = 2 },
    (d, p, c) => { c.sessionId = p.baseline.sessionId }, (d, p, c) => { c.sessionId = d.pairs[0].baseline.sessionId },
    (d, p, c) => { c.contaminated = true }, (d, p) => { delete p.baseline.contaminated },
    (d, p, c) => { c.strategy = 'private-other' }, (d) => { for (const p of d.pairs) p.candidate.strategy = p.baseline.strategy },
    (d, p) => { p.baseline.strategy = '' }, (d, p) => { p.applicable = false },
  ]) reject(update)
})

test('拒绝组间条件不一、整对跨宿主项目模型验收标准或用户周、无效周一', () => {
  for (const field of ['host', 'project', 'model', 'acceptance', 'userId', 'weekStart']) {
    const value = field === 'weekStart' ? '2026-12-21' : 'private-other'
    reject((d, p, c) => { c[field] = value })
    reject((d, p, c) => { p.baseline[field] = c[field] = value })
  }
  for (const week of ['2026-12-15', '2026-02-30', '2026-12-14T00:00:00Z', 'private']) {
    reject((d) => { for (const p of d.pairs) p.baseline.weekStart = p.candidate.weekStart = week })
  }
})

test('首交和终验两组分别报告缺失与应答率，未知不进失败或退化，不以总通过代替首交', () => {
  const data = batch(5)
  delete data.pairs[0].baseline.firstPassed
  data.pairs[1].candidate.firstPassed = null
  data.pairs[2].candidate.firstPassed = null
  data.pairs[3].candidate.passed = null
  const report = keep(data, 'missingFirstPass')
  assert.ok(report.reasons.includes('missingAcceptance'))
  assert.equal(report.status, 'insufficient')
  assert.equal(report.quality.comparable, false)
  assert.equal(report.quality.regressed, 0)
  assert.equal(report.quality.bothFailed, 0)
  assert.equal(report.firstPass.paired, 2)
  assert.equal(report.firstPass.baseline.responseRate, 0.8)
  assert.equal(report.firstPass.candidate.missing, 2)
  assert.equal(report.firstPass.candidate.responseRate, 0.6)
  assert.equal(report.acceptance.baseline.responseRate, 1)
  assert.equal(report.acceptance.candidate.responseRate, 0.8)
  assert.equal(report.acceptance.candidate.rate, 1)
  assert.equal(report.humanMinutes.tasks, 4)
  for (const p of data.pairs) {
    p.baseline.firstPassed = true
    p.candidate.passed = true
    p.candidate.firstPassed = false
  }
  assert.equal(keep(data, 'firstPassRegression').status, 'quality_regression')
})

test('终验通过数持平仍拦截单项退化，失败或单组通过仅进入全量账目', () => {
  const data = batch(6)
  data.pairs[0].baseline.passed = false
  data.pairs[1].candidate.passed = false
  data.pairs[2].baseline.passed = data.pairs[2].candidate.passed = false
  const report = keep(data, 'acceptanceRegression')
  assert.equal(report.status, 'quality_regression')
  assert.equal(report.quality.nonInferior, false)
  assert.equal(report.acceptance.delta, 0)
  assert.equal(report.quality.bothFailed, 1)
  assert.equal(report.humanMinutes.netSaved, 9)
  assert.equal(report.money.allRuns.baseline.subtotal, 6)
  assert.equal(report.tokens.allRuns.candidate.subtotal, 4800)
  for (const p of data.pairs) p.baseline.passed = false
  assert.equal(evaluatePilot(data).money.netSaved, null)
})

test('复发仅比较原规则适用且两组均有反馈的独立任务，零基线只报绝对差', () => {
  const data = batch(5)
  const [first, second, third] = data.pairs
  first.applicable = false
  first.baseline.recurred = null
  second.candidate.recurred = null
  const report = keep(data, 'missingRecurrence')
  assert.equal(report.recurrence.eligible, 4)
  assert.equal(report.recurrence.paired, 3)
  assert.equal(report.recurrence.candidate.responseRate, 0.75)
  assert.equal(report.recurrence.delta, -1)
  third.baseline.recurred = null
  keep(data, 'tooFewApplicableResponses')
  for (const p of data.pairs) p.baseline.recurred = p.candidate.recurred = false
  third.candidate.recurred = true
  const zero = keep(data, 'noRecurrenceBaseline').recurrence
  assert.equal(zero.relativeReduction, null)
  assert.equal(zero.delta, 0.25)
  third.candidate.recurred = false
  assert.equal(keep(data, 'noRecurrenceBaseline').recurrence.delta, 0)
})

test('30% 复发降幅、20% 干预降幅和五分钟维护上限均含边界', () => {
  const data = batch(10)
  data.overhead.maintenanceMinutes = 5
  for (const [i, p] of data.pairs.entries()) {
    p.candidate.humanMinutes = 8
    p.candidate.recurred = i < 7
  }
  assert.equal(evaluatePilot(data).recommendation, 'consider_candidate')
  data.pairs[0].candidate.humanMinutes = 8.01
  data.pairs[7].candidate.recurred = true
  data.overhead.maintenanceMinutes = 5.01
  const report = keep(data, 'interventionTargetMissed')
  assert.ok(report.reasons.includes('maintenanceOverLimit'))
  assert.ok(report.reasons.includes('recurrenceTargetMissed'))
  for (const p of data.pairs) p.baseline.humanMinutes = 0
  assert.equal(keep(data, 'noInterventionBaseline').humanMinutes.relativeReduction, null)
})

test('三项指标分别移除各自最佳任务，整批开销仍完整保留，抵消或转负均不稳健', () => {
  const data = batch()
  const [a, b, c] = data.pairs
  a.candidate.humanMinutes = 0
  b.candidate.humanMinutes = c.candidate.humanMinutes = 8.5
  b.candidate.paid = 0
  a.candidate.paid = c.candidate.paid = 0.96
  c.candidate.tokens = 0
  a.candidate.tokens = b.candidate.tokens = 990
  const result = keep(data, 'humanMinutesNotRobust')
  assert.equal(result.humanMinutes.netSaved, 10)
  assert.equal(result.humanMinutes.withoutBestNet, 0)
  assert.equal(result.money.netSaved, 0.98)
  assert.equal(result.money.withoutBestNet, -0.02)
  assert.equal(result.tokens.withoutBestNet, -80)
  assert.ok(result.reasons.includes('tokensNotRobust'))
  assert.ok(result.reasons.includes('moneyNotRobust'))
  for (const p of data.pairs) p.candidate.paid = 1.1
  assert.equal(evaluatePilot(data).money.netSaved, -0.4)
  assert.ok(evaluatePilot(data).tokens.netSaved > 0)
})

test('缺失不补零或换算，干预、费用、Token 各自提供覆盖率', () => {
  for (const [key, metric] of [['humanMinutes', 'humanMinutes'], ['paid', 'money'], ['tokens', 'tokens']]) {
    const data = batch()
    data.pairs[0].candidate[key] = null
    const report = keep(data, `${metric}Unknown`)
    assert.equal(report[metric].coverage, 2 / 3)
    assert.equal(report[metric].netSaved, null)
    assert.equal(report[metric].withoutBestNet, null)
    assert.equal(report[metric].allRuns.candidate.missing, 1)
    assert.equal(report[metric === 'tokens' ? 'money' : 'tokens'].robust, true)
  }
  const data = batch()
  delete data.overhead.extraReworkMinutes
  assert.equal(keep(data, 'humanMinutesUnknown').humanMinutes.netSaved, null)
  data.overhead = { maintenanceMinutes: 0, extraReworkMinutes: 0 }
  const report = keep(data, 'moneyUnknown')
  assert.equal(report.humanMinutes.netSaved, 12)
  assert.equal(report.tokens.netSaved, null)
})

test('接入、提醒与自动变更独立审计，恢复必须核对实际版本，空集不算达标', () => {
  const data = batch()
  assert.deepEqual(evaluatePilot(data).audit, { onboarding: null, reminders: null, autoChanges: null })
  data.audit = pilotExample().audit
  const valid = evaluatePilot(data).audit
  assert.equal(valid.onboarding.rate, 0.95)
  assert.equal(valid.onboarding.met, true)
  assert.equal(valid.reminders.met, true)
  assert.equal(valid.autoChanges.met, true)
  const change = data.audit.autoChanges[0]
  data.audit.autoChanges.push({}, { ...change, restoredVersion: 'private-wrong' }, { ...change, result: 'failed' })
  data.audit.reminders[1] = 2
  data.audit.onboarding.failed++
  const audit = evaluatePilot(data).audit
  assert.equal(audit.onboarding.met, false)
  assert.equal(audit.reminders.daysOverLimit, 1)
  assert.equal(audit.autoChanges.rate, 0.25)
  assert.equal(audit.autoChanges.met, false)
  assert.doesNotMatch(JSON.stringify(audit), /private/)
  data.audit = { autoChanges: [], onboarding: { recorded: 0, skipped: 2, failed: 0, noEvent: 0 } }
  assert.equal(evaluatePilot(data).audit.autoChanges.met, null)
  assert.equal(evaluatePilot(data).audit.onboarding.met, null)
})

test('拒绝额外字段、混合币种、模拟计价、负数、错误类型、不安全总额及非法审计', () => {
  for (const update of [
    (d) => { d.source = 'scenario' }, (d) => { d.pairs = [] }, (d) => { d.overhead = null },
    (d) => { d.overhead.humanMinutes = 3 }, (d) => { d.overhead.extraReworkMinutes = -1 },
    (d, p, c) => { c.currency = 'EUR' }, (d, p, c) => { delete c.currency }, (d) => { d.overhead.currency = 'EUR' },
    (d, p, c) => { c.billing = {} }, (d, p, c) => { c.paid = '1' }, (d, p, c) => { c.humanMinutes = Infinity },
    (d, p, c) => { c.tokens = 0.5 }, (d, p, c) => { c.passed = false; c.tokens = Number.MAX_SAFE_INTEGER },
    (d, p, c) => { c.firstPassed = 0 }, (d, p, c) => { c.passed = 'unknown' }, (d, p, c) => { c.recurred = 1 },
    (d) => { d.audit = { reminders: [1] } }, (d) => { d.audit = { autoChanges: [{ result: 'private-other' }] } },
  ]) reject(update)
})
