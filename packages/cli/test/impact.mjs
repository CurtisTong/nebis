import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

const file = 'private-input.json'

function sandbox(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-impact-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const cwd = path.join(root, 'private-project')
  const home = path.join(root, 'private-home')
  for (const dir of [cwd, home]) fs.mkdirSync(dir)
  const env = { ...process.env, HOME: home, USERPROFILE: home }
  delete env.DSH_PROFILE_DIR
  delete env.NEBIS_TEAM_DIR
  const script = `
    import { cmdImpact } from '${new URL('../src/impact.mjs', import.meta.url)}'
    import { setJsonRequested } from '${new URL('../src/cli-core.mjs', import.meta.url)}'
    const [flags, args] = JSON.parse(process.argv[1])
    setJsonRequested(flags.json)
    cmdImpact(flags, args, process.cwd())`
  const snapshot = () => fs.readdirSync(root, { recursive: true }).map((name) => [name, fs.statSync(path.join(root, name)).mtimeMs])
  return (data, flags = {}, status = 0, args = []) => {
    if (data !== undefined) fs.writeFileSync(path.join(cwd, file), typeof data === 'string' ? data : JSON.stringify(data))
    const options = { json: true, file, ...flags }
    const before = snapshot()
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', script, JSON.stringify([options, args])], { cwd, env, encoding: 'utf8' })
    assert.equal(result.status, status, result.stderr)
    assert.deepEqual(snapshot(), before)
    assert.doesNotMatch(result.stdout + result.stderr, /private|nebis-impact-|ENOENT|SyntaxError/i)
    if (!options.json) return result.stdout
    const output = JSON.parse(result.stdout)
    if (status) {
      assert.equal(output.code, status)
      assert.ok(output.error)
    }
    return output
  }
}

function pair(id, baseline = {}, candidate = {}) {
  const common = { model: 'private-model', acceptance: 'private-check', passed: true }
  return {
    taskId: `private-${id}`,
    baseline: { ...common, corrections: 2, humanMinutes: 10.5, tokens: 400, ...baseline },
    candidate: { ...common, corrections: 1, humanMinutes: 8, tokens: 350, ...candidate },
  }
}

function input(...pairs) {
  return { source: 'real', overhead: { humanMinutes: 3, tokens: 100 }, pairs }
}

test('双通过配对的纠正数、人工分钟和 Token 各自计算，整批开销只扣一次', (t) => {
  const run = sandbox(t)
  const data = input(pair(1), pair(2), pair(3, {}, { tokens: 500, corrections: 5 }))
  const report = run(data)
  assert.deepEqual(Object.keys(report).sort(), ['corrections', 'humanMinutes', 'note', 'pairs', 'quality', 'source', 'status', 'tokens', 'warnings'])
  assert.equal(report.source, 'real')
  assert.equal(report.status, 'observed')
  assert.equal(report.pairs, 3)
  assert.deepEqual(report.warnings, [])
  assert.deepEqual(report.corrections, { pairs: 3, baseline: 6, candidate: 7, reduction: -1 })
  assert.deepEqual(report.humanMinutes, { pairs: 3, baseline: 31.5, candidate: 24, overhead: 3, netSaved: 4.5 })
  assert.deepEqual(report.tokens, { pairs: 3, baseline: 1200, candidate: 1200, overhead: 100, netSaved: -100 })
  const text = run(data, { json: false })
  assert.match(text, /3\/3/)
  assert.match(text, /4\.5/)
  assert.match(text, /-100/)
})

test('小数分钟恰好抵消时不报告微小收益，零开销与零纠正都是实测值', (t) => {
  const run = sandbox(t)
  const zero = { corrections: 0, tokens: 0 }
  const data = input(pair(1, { ...zero, humanMinutes: 0.4 }, { ...zero, humanMinutes: 0.1 }))
  data.overhead = { humanMinutes: 0.3, tokens: 0 }
  const report = run(data)
  assert.equal(report.humanMinutes.netSaved, 0)
  assert.equal(report.tokens.netSaved, 0)
  assert.equal(report.corrections.reduction, 0)
})

test('通过数持平也标出退化，单方失败与双失败均不得计作节省', (t) => {
  const run = sandbox(t)
  const fail = { passed: false, humanMinutes: 0, tokens: 0, corrections: 0 }
  const data = input(pair(1), pair(2, {}, fail), pair(3, fail), pair(4, fail, fail))
  const report = run(data)
  assert.equal(report.status, 'quality_regression')
  assert.equal(report.pairs, 4)
  assert.deepEqual(report.quality, { baselinePassed: 2, candidatePassed: 2, improved: 1, regressed: 1, bothPassed: 1, bothFailed: 1, deltaPassed: 0 })
  assert.deepEqual(report.corrections, { pairs: 1, baseline: 2, candidate: 1, reduction: 1 })
  assert.deepEqual(report.humanMinutes, { pairs: 1, baseline: 10.5, candidate: 8, overhead: 3, netSaved: -0.5 })
  assert.deepEqual(report.tokens, { pairs: 1, baseline: 400, candidate: 350, overhead: 100, netSaved: -50 })
  assert.ok(report.warnings.some((w) => /regress/i.test(w)))
  assert.ok(report.warnings.some((w) => /insufficient/i.test(w)))
  const text = run(data, { json: false })
  assert.match(text, /quality_regression/)
  assert.match(text, /2\/4/)
  assert.match(text, /1\/4/)
})

test('无双通过时仅展示质量变化、已知开销和样本不足，不将未知差额填零', (t) => {
  const run = sandbox(t)
  const data = input(pair(1, { passed: false }))
  const report = run(data)
  assert.equal(report.status, 'insufficient')
  assert.equal(report.quality.deltaPassed, 1)
  assert.equal(report.corrections.reduction, null)
  for (const unit of ['humanMinutes', 'tokens']) {
    assert.equal(report[unit].pairs, 0)
    assert.equal(report[unit].netSaved, null)
    assert.equal(report[unit].overhead, data.overhead[unit])
  }
  assert.match(run(data, { json: false }), /n\/a/i)
})

test('示例可直接编辑和回读，报告保留示例标记', (t) => {
  const run = sandbox(t)
  const flags = { file: undefined, examples: true }
  const data = run(undefined, flags)
  assert.deepEqual(JSON.parse(run(undefined, { ...flags, json: false })), data)
  assert.equal(data.source, 'example')
  const report = run(data)
  assert.equal(report.source, 'example')
  assert.ok(report.warnings.some((w) => /example/i.test(w)))
  assert.match(run(data, { json: false }), /example/i)
})

test('拒绝重复、空数据、不可比和不完整记录，包括失败配对', (t) => {
  const run = sandbox(t)
  const data = input(pair(1))
  for (const invalid of [
    null, [], {}, 'private-invalid-json', '', input(), { ...data, pairs: {} }, { ...data, source: 'private' },
    { ...data, overhead: null }, { ...data, source: undefined }, { ...data, 'private-extra': true },
    input(null), input(pair(1), pair(1)), input(pair(1), { ...pair(2), taskId: ' private-1 ' }),
    input({ ...pair(1), taskId: '  ' }), input({ ...pair(1), candidate: undefined }),
    input(pair(1, { model: 'private-other' })), input(pair(1, {}, { acceptance: 'private-other' })),
    input(pair(1, { model: '' })), input(pair(1, {}, { acceptance: null })), input(pair(1, { passed: 1 })),
    input(pair(1, { passed: false, tokens: undefined })), input(pair(1, {}, { corrections: '1' })),
    input(pair(1, { corrections: -1 })), input(pair(1, { corrections: 1.1 })), input(pair(1, { humanMinutes: -0.2 })),
    input(pair(1, { humanMinutes: null })), input(pair(1, {}, { tokens: 0.5 })), input(pair(1, {}, { tokens: -1 })),
    { ...data, overhead: { tokens: 0 } }, { ...data, overhead: { humanMinutes: -1, tokens: 0 } },
    { ...data, overhead: { humanMinutes: 0, tokens: '0' } },
    input(pair(1, { tokens: Number.MAX_SAFE_INTEGER }), pair(2)),
  ]) run(invalid, {}, 2)
})

test('拒绝写入、歧义参数和不可读文件，错误不回显路径或内容', (t) => {
  const run = sandbox(t)
  const data = input(pair(1))
  for (const flags of [
    { file: undefined }, { file: '' }, { file: '.' }, { file: 'private-missing' }, { file: 'https://private.invalid/data' },
    { write: true }, { apply: true }, { emit: 'private-path' }, { examples: true }, { examples: true, file: undefined, write: true },
  ]) run(data, flags, 2)
  run(data, {}, 2, ['private-arg'])
  run('private-bad-json', { json: false }, 2)
})
