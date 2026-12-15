import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { efficiencyScore } from '../src/score.mjs'

const cli = fileURLToPath(new URL('../bin/nebis.mjs', import.meta.url))
const billing = { provider: 'demo', model: 'm1', input: 100, cacheRead: 10, cacheWrite: 2, output: 3 }
const start = (mode = 'auto') => ({ id: randomUUID(), mode, outcome: 'started' })
function sandbox(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-maintenance-')))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const home = path.join(root, 'home')
  const cwd = path.join(root, 'project')
  for (const dir of [home, cwd]) fs.mkdirSync(dir)
  function run(args, input, status = 0) {
    const p = spawnSync(process.execPath, [cli, ...args, '--json'], { cwd, input: JSON.stringify(input), encoding: 'utf8',
      env: { PATH: process.env.PATH, HOME: home, USERPROFILE: home } })
    assert.equal(p.status, status, p.stderr + p.stdout)
    if (args[0] === 'reflection-usage') assert.doesNotMatch(p.stdout + p.stderr, /private-text|nebis-maintenance-/)
    return JSON.parse(p.stdout)
  }
  run(['init'])
  const store = path.join(cwd, '.nebis')
  const usage = (input, status) => run(['reflection-usage', '--scope', 'project'], input, status)
  fs.writeFileSync(path.join(store, 'prices.json'), JSON.stringify({ basis: 'estimate', prices: [
    { provider: 'demo', model: 'm1', effectiveFrom: '2020-01-01', currency: 'USD', input: 1, cacheRead: 0.1, cacheWrite: 2, output: 5 },
  ] }))
  return { cwd, store, run, usage }
}

test('复盘按实际请求计入维护费，完成回执重送不重复计费，失败重试独立计量', (t) => {
  const { run, usage } = sandbox(t)
  run(['hook', '--tool', 'zcode'], { hook_event_name: 'Stop', session_id: 'test', billing })
  run(['feedback', '--accepted', '--write'])
  assert.equal(run(['daily']).accounting.perAcceptedDelivery, 0.00012)
  const first = start()
  assert.equal(usage(first).recorded, true)
  assert.equal(usage(first).duplicate, true)
  assert.equal(run(['daily']).accounting.perAcceptedDelivery, null)
  const failure = { ...first, outcome: 'failed', billing }
  assert.equal(usage(failure).duplicate, false)
  assert.equal(usage(failure).duplicate, true)
  usage({ ...failure, outcome: 'success' }, 2)
  const retry = start('manual')
  usage(retry)
  usage({ ...retry, outcome: 'success', billing, tokens: 115 })
  const daily = run(['daily'])
  assert.equal(daily.tasks.tasks, 1)
  assert.equal(daily.accounting.acceptedDeliveries, 1)
  assert.equal(daily.accounting.perAcceptedDelivery, 0.00036)
  assert.equal(daily.accounting.purposes.find((p) => p.purpose === 'maintenance').costs[0].amount, 0.00024)
  const ref = daily.cost.usage.reflection
  assert.deepEqual([ref.attempts, ref.priced, ref.unknownTokens, ref.tokens, ref.auto, ref.manual], [2, 2, 0, 230, 1, 1])
  assert.equal(ref.outcomes.failed, 1)
  assert.equal(ref.costs[0].amount, 0.00024)
  assert.equal(run(['today']).reflectionUsage.tokens, 230)
  assert.equal(run(['weekly']).accounting.total, 0.00036)
  assert.equal(run(['roi']).accounting.total, 0.00036)
  assert.equal(run(['cost', '--tool', 'zcode']).coverage.observed, 1)
  assert.equal(run(['cost', '--tool', 'deepseek-harness']).coverage.observed, 2)
  assert.equal(run(['cost', '--model', 'missing']).coverage.observed, 0)
  assert.equal(run(['feedback', '--pending']).total, 0)
  assert.equal(run(['status']).counter.n, 1)
})

test('未发调用不计费，取消、缺分桶、损坏记录不推算免费，拒绝越界和敏感字段', (t) => {
  const { store, run, usage } = sandbox(t)
  const one = start()
  const dir = path.join(store, 'stats', 'reflection-usage')
  for (const invalid of [{ ...one, id: '../outside' }, { ...one, note: 'private-text' }, { ...one, billing },
    { ...one, outcome: 'success' }, { ...one, outcome: 'failed', billing: { ...billing, input: -1 } }]) usage(invalid, 2)
  usage(one)
  usage({ ...one, outcome: 'skipped' })
  assert.equal(run(['cost']).coverage.observed, 0)
  const two = start()
  usage(two)
  usage({ ...two, outcome: 'cancelled', tokens: 30, billing }, 2)
  usage({ ...two, outcome: 'cancelled', tokens: 30 })
  const three = start()
  usage(three)
  usage({ ...three, outcome: 'failed' })
  const ref = run(['today']).reflectionUsage
  assert.deepEqual([ref.attempts, ref.unpriced, ref.knownTokens, ref.unknownTokens, ref.tokens], [2, 2, 30, 1, null])
  for (const file of fs.readdirSync(dir)) assert.ok(!fs.readFileSync(path.join(dir, file), 'utf8').includes(one.id))
  fs.writeFileSync(path.join(dir, 'a'.repeat(64) + '.json'), '{')
  assert.equal(run(['cost']).usage.reflection.incomplete, true)
  fs.renameSync(dir, `${dir}-old`)
  fs.symlinkSync(`${dir}-old`, dir, 'junction')
  usage(start(), 2)
  assert.equal(run(['cost']).usage.reflection.incomplete, true)
})

test('复盘只影响单位成本，不稀释交付质量分母，计量不完整时不可评分', () => {
  const group = (offset) => Array.from({ length: 7 }, (_, i) => ({ id: `t${offset + i}`, startedAt: new Date(Date.UTC(2026, 1, offset + i)).toISOString(),
    model: 'm', type: 'bugfix', amount: 1, currency: 'USD', humanMinutes: 1, maintenanceMinutes: 0, tokens: 10,
    turns: 1, accepted: true, corrected: false, failed: false, firstPass: true }))
  const ref = { attempts: 1, priced: 1, costs: [{ currency: 'USD', amount: 7 }] }
  const score = (reflection) => efficiencyScore(group(8), group(1), { days: 7, reflection })
  const value = (report) => report.metrics.find((m) => m.id === 'costPerSuccess').current
  assert.equal(value(score(ref)).value, 2)
  assert.equal(value(score(ref)).denominator, 7)
  assert.equal(value(score({ ...ref, priced: 0 })).value, null)
  assert.equal(value(score({ ...ref, costs: [{ currency: 'EUR', amount: 7 }] })).value, null)
})
