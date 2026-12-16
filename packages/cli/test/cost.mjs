import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { buildCost, loadPrices, priceRow } from '../src/cost.mjs'
import { normalize } from '../src/record.mjs'

const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-cost-'))
const home = path.join(sandbox, 'home')
const cwd = path.join(sandbox, 'private-project')
const store = path.join(cwd, '.nebis')
const queue = path.join(store, 'queue')
fs.mkdirSync(home)
fs.mkdirSync(queue, { recursive: true })
process.env.HOME = process.env.USERPROFILE = home
delete process.env.DSH_PROFILE_DIR
delete process.env.NEBIS_TEAM_DIR

const now = Date.parse('2026-03-04T00:00:00Z')
const rate = { provider: 'demo', model: 'm1', currency: 'USD', effectiveFrom: '2026-03-01', input: 2, cacheRead: 0.2, cacheWrite: 2.5, output: 8 }
const billing = { provider: 'demo', model: 'm1', input: 1000, cacheRead: 500, cacheWrite: 200, output: 300 }
const row = { project: path.basename(cwd), tool: 'codex', source: 'native-hook', session: 'private-session',
  ts: '2026-03-01T00:00:00Z', signals: [], billing, cwd, tokens: { in: 99999, out: 99999 } }
const rates = [{ ...rate, effectiveFrom: '2026-03-02', input: 3 }, rate, { ...rate, provider: 'other', currency: 'CNY' }]
const file = path.join(store, 'prices.json')
const save = (prices) => fs.writeFileSync(file, JSON.stringify({ prices }))
const report = (rows, options) => buildCost('project', cwd, { now, rows, ...options })
const run = (flags) => spawnSync(process.execPath, ['--input-type=module', '-e', `
  import { cmdCost } from '${new URL('../src/cost.mjs', import.meta.url).href}'
  import { setJsonRequested } from '${new URL('../src/cli-core.mjs', import.meta.url).href}'
  setJsonRequested(true)
  cmdCost(${JSON.stringify(flags)}, [], process.cwd())`], { cwd, encoding: 'utf8' })

try {
  assert.equal(report([row]).status, 'unknown')
  assert.deepEqual(report([]).subtotals, [])
  assert.equal(fs.existsSync(file), false)
  const example = run({ examples: true })
  assert.equal(example.status, 0, example.stderr)
  fs.writeFileSync(file, example.stdout)
  assert.ok(loadPrices('project', cwd))
  save(rates)
  const prices = loadPrices('project', cwd)
  const quote = (changes) => priceRow({ ...row, ...changes }, prices)
  assert.deepEqual(quote(), { priced: true, currency: 'USD', amount: 0.005, effectiveFrom: '2026-03-01' })
  assert.equal(quote({ ts: '2026-03-02T01:00:00+02:00' }).amount, 0.005)
  assert.equal(quote({ ts: '2026-03-02' }).amount, 0.006)
  for (const ts of ['2026-02-28', '2026-02-30', 'bad', null]) assert.equal(quote({ ts }).amount, null)
  for (const input of [-1, '1', null, undefined, 0.1, Number.MAX_SAFE_INTEGER + 1]) {
    assert.equal(quote({ billing: { ...billing, input } }).priced, false)
  }
  assert.equal(quote({ billing: { ...billing, provider: 'DEMO' } }).amount, null)
  const req = { ...row, requestId: 'private-request' }
  const next = { ...req, requestId: 'second', ts: '2026-03-02' }
  const other = { ...row, source: 'plugin', session: 'other', tool: 'dsh', billing: { ...billing, provider: 'other' } }
  const good = [req, req, next, other, { ...row, source: 'agent' }, { ...row, kind: 'fixture' },
    { ...row, ts: '2026-03-05' }, { ...row, ts: '2026-01-01' }, { ...row, project: 'elsewhere' }]
  const result = report(good)
  assert.equal(result.status, 'complete')
  assert.deepEqual(result.coverage, { observed: 3, priced: 3, unpriced: 0, duplicates: 1 })
  assert.deepEqual(result.subtotals, [{ currency: 'CNY', amount: 0.005 }, { currency: 'USD', amount: 0.011 }])
  for (const tool of ['opencode', 'deepseek-harness']) {
    const delivery = (ids) => ({ ...normalize({ ts: row.ts, usageKind: 'turn', billing, ...ids },
      { cwd, tool, source: 'plugin' }), project: row.project })
    const retry = report([delivery({ request_id: 'req1' }), delivery({ request_id: 'req1' }), delivery({ requestId: 'req1' })])
    assert.deepEqual(retry.coverage, { observed: 1, priced: 1, unpriced: 0, duplicates: 2 })
    assert.deepEqual(retry.subtotals, [{ currency: 'USD', amount: 0.005 }])
    const independent = report([delivery({}), delivery({})])
    assert.deepEqual(independent.coverage, { observed: 2, priced: 2, unpriced: 0, duplicates: 0 })
    assert.deepEqual(independent.subtotals, [{ currency: 'USD', amount: 0.01 }])
  }
  const turn = { ...row, source: 'plugin', tool: 'opencode' }
  const secondTurn = { ...turn, ts: '2026-03-01T01:00:00Z', billing: { ...billing, input: 2000 } }
  assert.equal(report([turn, secondTurn, secondTurn]).subtotals[0]?.amount, 0.012)
  const stop = { ...req, tool: 'zcode' }
  const signal = { ...row, tool: 'zcode', outcome: 'partial', billing: undefined, tokens: { in: 0, out: 0 }, signals: [{ type: 'S1' }] }
  assert.equal(report([signal, stop]).subtotals[0]?.amount, 0.005)
  assert.equal(report([signal]).status, 'unknown')
  const many = report(Array.from({ length: 100 }, (_, i) => ({ ...req, requestId: String(i) })))
  assert.equal(many.subtotals[0].amount, 0.5)
  assert.equal(many.groups[0].amount, 0.5)
  assert.equal(result.groups.length, 3)
  assert.equal(result.groups[0].tokens.cacheWrite, 200)
  assert.doesNotMatch(JSON.stringify(result), /private-|99999/)
  assert.deepEqual(report(good, { tool: 'codex', model: 'm1' }).subtotals, [{ currency: 'USD', amount: 0.011 }])
  assert.equal(report(good, { model: 'm2' }).status, 'unknown')
  const partial = report([row, { ...other, billing: undefined }, { ...req, session: 'x', billing: { ...billing, model: 'private-model' } }])
  assert.equal(partial.status, 'partial')
  assert.equal(partial.coverage.unpriced, 2)
  assert.doesNotMatch(JSON.stringify(partial), /private-/)
  for (const rows of [[req, row], [row, { ...row, source: 'plugin' }], [req, { ...req, billing: { ...billing, output: 2 } }],
    [row, { ...row, billing: { ...billing, input: 10 } }]]) {
    assert.equal(report(rows).status, 'unknown')
    assert.deepEqual(report(rows, { model: 'm1' }).subtotals, [])
  }
  const collision = { ...req, billing: { ...billing, model: 'm2' } }
  for (const rows of [[req, collision, next], [collision, req, next]]) {
    assert.equal(report(rows, { model: 'm1' }).status, 'partial')
  }
  const zero = { ...billing, input: 0, cacheRead: 0, cacheWrite: 0, output: 0 }
  assert.equal(quote({ billing: zero }).amount, 0)
  const huge = { ...req, billing: { ...zero, input: Number.MAX_SAFE_INTEGER } }
  assert.equal(report([huge, next]).groups.length, 2)
  const overflow = report([huge, { ...huge, requestId: 'second' }])
  assert.equal(overflow.groups[0].tokens.input, null)
  assert.equal(overflow.status, 'partial')
  fs.writeFileSync(path.join(queue, '2026-03-01.jsonl'), JSON.stringify(row) + '\n')
  assert.equal(report().status, 'complete')
  fs.writeFileSync(path.join(queue, 'now.jsonl'), JSON.stringify({ ...row, ts: new Date().toISOString() }) + '\n')
  const cli = run({ json: true, scope: 'project', tool: 'codex', model: 'm1' })
  assert.equal(cli.status, 0, cli.stderr)
  assert.equal(JSON.parse(cli.stdout).status, 'complete')
  assert.doesNotMatch(cli.stdout, /private-/)
  fs.writeFileSync(path.join(queue, 'bad.jsonl'), '{private-data\n')
  assert.equal(report().status, 'partial')
  fs.writeFileSync(path.join(cwd, 'override.json'), JSON.stringify({ prices: [{ ...rate, output: 0 }] }))
  assert.equal(report([row], { pricesFile: 'override.json' }).subtotals[0].amount, 0.0026)
  for (const invalid of [[rate, rate], [rate, { ...rate, currency: 'EUR' }], [{ ...rate, cacheRead: -1 }],
    [{ ...rate, input: '2' }], [{ ...rate, effectiveFrom: '2026-02-30' }], [{ ...rate, currency: 'usd' }],
    [{ ...rate, model: '*' }], [{ ...rate, cacheWrite: undefined }], [{ ...rate, extra: 1 }]]) {
    save(invalid)
    assert.throws(() => loadPrices('project', cwd), /price/i)
  }
  fs.writeFileSync(file, JSON.stringify({ prices: [rate] }).replace('"input":2', '"input":-1,"input":2'))
  assert.throws(() => loadPrices('project', cwd), /duplicate/)
  fs.writeFileSync(file, '{private-data')
  for (const flags of [{ prices: 'private-file' }, {}, { examples: true, prices: file }, { write: true }]) {
    const failed = run({ ...flags, json: true })
    assert.equal(failed.status, 2, failed.stderr)
    assert.equal(JSON.parse(failed.stdout).code, 2)
    assert.doesNotMatch(failed.stderr + failed.stdout, /private-/)
  }
  console.log('cost tests passed')
} finally {
  fs.rmSync(sandbox, { recursive: true, force: true })
}
