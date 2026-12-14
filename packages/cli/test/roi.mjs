import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const cli = fileURLToPath(new URL('../bin/nebis.mjs', import.meta.url))
const run = (input, cacheRead = 0, output = 0) => ({ model: 'test$m', acceptance: 'same', passed: true, corrections: 0,
  humanMinutes: 0, tokens: input + cacheRead + output,
  billing: { provider: 'test', model: 'test$m', ts: '2026-04-05', input, cacheRead, cacheWrite: 0, output } })
const price = { provider: 'test', model: 'test$m', effectiveFrom: '2026-01-01', currency: 'USD', input: 1, output: 5, cacheRead: 0.1, cacheWrite: 1 }
function sandbox(t) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-roi-'))
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }))
  const env = { PATH: process.env.PATH, HOME: cwd, USERPROFILE: cwd }
  return (args, data, prices = [price], code = 0) => {
    if (data) fs.writeFileSync(path.join(cwd, 'pairs.json'), JSON.stringify(data))
    fs.writeFileSync(path.join(cwd, 'prices.json'), JSON.stringify({ basis: 'scenario', prices }))
    const result = spawnSync(process.execPath, [cli, ...args, '--json'], { cwd, env, encoding: 'utf8' })
    assert.equal(result.status, code, result.stderr)
    return JSON.parse(result.stdout)
  }
}
const args = ['roi', '--file', 'pairs.json', '--prices', 'prices.json']
const pair = (taskId, baseline, candidate) => ({ taskId, baseline, candidate })
const overhead = { tokens: 0, humanMinutes: 0 }

test('净收益移除最大单项后变号，计入整批维护费', (t) => {
  const pairs = [-294, -370, 27558, 118533, -24145].map((delta, i) => pair(`task-${i}`, run(200000), run(200000 - delta)))
  const { tokens, money } = sandbox(t)(args, { source: 'real', pairs, overhead: { ...overhead, tokens: 83605 } }).paired
  assert.equal(tokens.netSaved, 37677)
  assert.equal(tokens.withoutBestNet, -80856)
  assert.equal(tokens.signFlip, true)
  assert.equal(tokens.worst.saved, -24145)
  assert.equal(money.status, 'unknown')
})

test('分项计价可反转总用量方向，示例、重复轮、缺项、混合币种和退化分别处理', (t) => {
  const invoke = sandbox(t)
  const data = { source: 'example', overhead: { humanMinutes: 0, tokens: 83605, billing: run(8251, 75054, 300).billing },
    pairs: [pair('one', run(137377, 1595156, 9008), run(147703, 1464814, 7742))] }
  const report = invoke(args, data).paired
  assert.equal(report.source, 'example')
  assert.equal(report.tokens.netSaved, 37677)
  assert.equal(report.money.netSaved, -0.0082182)
  assert.equal(report.money.basis, 'scenario')
  assert.equal(report.money.withoutBestNet, null)
  assert.equal(invoke(args, data, []).paired.money.status, 'unknown')
  data.pairs[0].baseline.billing.ts = '2026-05-01'
  assert.equal(invoke(args, data, [price, { ...price, effectiveFrom: '2026-05-01', currency: 'EUR' }]).paired.money.reason, 'mixedCurrencies')
  data.pairs.push({ ...data.pairs[0], round: 2, candidate: { ...data.pairs[0].candidate, passed: false } })
  const result = invoke(args, data).paired
  assert.equal(result.status, 'quality_regression')
  assert.equal(result.tasks, 1)
  assert.equal(result.money.netSaved, report.money.netSaved)
  data.pairs[0].baseline.billing.requestId = 'duplicate'
  invoke(args, data, [price], 2)
})

test('无配对不推算收益，日报周报只读，拒绝不适用的标志', (t) => {
  const invoke = sandbox(t)
  for (const [name, days] of [['roi', 30], ['daily', 1], ['weekly', 7]]) {
    const report = invoke([name, '--locale', 'zh'])
    assert.equal(report.paired, null)
    assert.equal(report.window.days, days)
    assert.equal(report.cost.status, 'unknown')
    assert.equal(report.tasks.acceptance.rate, null)
    invoke([name, '--write'], null, [], 2)
  }
  invoke(['daily', '--days', '2'], null, [], 2)
  invoke(['weekly', '--impact', 'missing.json'], null, [], 2)
})
