import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { analyzeImpact } from '../src/impact.mjs'

const file = 'private-input.json'

function tempDir(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nebis-impact-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  return root
}

function sandbox(t) {
  const root = tempDir(t)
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

test('同一任务多轮只占一个样本，先在任务内取中位，费用按整批实测扣一次', (t) => {
  const run = sandbox(t)
  const repeated = [1, 2, 3].map((round) => ({ ...pair(1), round, difficulty: 'hard', knowledgeIds: ['memory:m-1'] }))
  const report = run(input(...repeated))
  assert.equal(report.status, 'insufficient')
  assert.match(report.warnings.join(' '), /distinct tasks/i)
  assert.equal(report.pairs, 3)
  assert.equal(report.humanMinutes.netSaved, 4.5)
  assert.equal(report.tokens.netSaved, 50)
  const { overall, byDifficulty, byKnowledge } = report.breakdown
  assert.equal(overall.tasks, 1)
  assert.equal(overall.bothPassedTasks, 1)
  assert.equal(overall.repeatedTasks, 1)
  assert.equal(overall.alwaysBothPassedRepeatedTasks, 1)
  assert.equal(overall.tokens.consistentSavingsTasks, 1)
  assert.equal(overall.tokens.grossSaved, 150)
  assert.equal(overall.tokens.medianSaved, 50)
  assert.deepEqual(byDifficulty.hard, overall)
  assert.equal(byDifficulty.standard.tasks, 0)
  assert.equal(byDifficulty.standard.tokens.medianSaved, null)
  assert.deepEqual(byKnowledge.single, [{ knowledgeId: 'memory:m-1', ...overall }])
  assert.doesNotMatch(JSON.stringify(report.breakdown), /"(?:netSaved|overhead)"/)

  const mixed = input(...repeated, pair(2, {}, { tokens: 500 }), pair(3, {}, { tokens: 600 }))
  const batch = run(mixed)
  assert.equal(batch.status, 'observed')
  assert.equal(batch.breakdown.overall.tokens.medianSaved, -100)
  assert.equal(batch.breakdown.overall.tokens.grossSaved, -150)
  assert.equal(batch.tokens.netSaved, -250)
  assert.equal(batch.breakdown.byDifficulty.standard.tokens.medianSaved, -150)
  assert.equal(batch.breakdown.byKnowledge.unknown.pairs, 2)
  assert.deepEqual(run(input(...mixed.pairs.reverse())), batch)
})

test('质量退化优先，按实际曝光拆组，共同曝光和缺失标注不归入单条知识', (t) => {
  const run = sandbox(t)
  const fail = { passed: false, tokens: 0 }
  const data = input(
    { ...pair(1), knowledgeIds: ['skill:lint'] },
    { ...pair(1, {}, fail), round: 2, difficulty: 'standard', knowledgeIds: ['skill:lint'] },
    { ...pair(1, fail), round: 3, knowledgeIds: ['memory:m-2'] },
    { ...pair(2), difficulty: 'hard', knowledgeIds: ['skill:lint', 'memory:m-hidden'] },
    { ...pair(3, fail, fail), difficulty: 'hard', knowledgeIds: [] },
    pair(4),
  )
  const report = run(data)
  const { overall, byDifficulty, byKnowledge } = report.breakdown
  assert.equal(report.status, 'quality_regression')
  assert.equal(report.quality.deltaPassed, 0)
  assert.equal(report.tokens.netSaved, 50)
  assert.equal(overall.tasks, 4)
  assert.equal(overall.bothPassedTasks, 3)
  assert.equal(overall.regressedTasks, 1)
  assert.equal(overall.alwaysBothPassedRepeatedTasks, 0)
  assert.equal(overall.tokens.consistentSavingsTasks, 0)
  assert.equal(byDifficulty.standard.status, 'quality_regression')
  assert.equal(byDifficulty.hard.status, 'insufficient')
  assert.equal(byDifficulty.hard.quality.bothFailed, 1)
  const { single, joint, unexposed, unknown } = byKnowledge
  assert.deepEqual(single.map((s) => s.knowledgeId), ['memory:m-2', 'skill:lint'])
  assert.equal(single[0].quality.improved, 1)
  assert.equal(single[0].tokens.grossSaved, null)
  assert.equal(single[1].status, 'quality_regression')
  assert.equal(single[1].tasks, 1)
  assert.equal(single[1].pairs, 2)
  assert.equal(single[1].quality.regressed, 1)
  assert.equal(single[1].tokens.grossSaved, 50)
  assert.equal(joint.pairs, 1)
  assert.equal(joint.tokens.grossSaved, 50)
  assert.equal(unexposed.quality.bothFailed, 1)
  assert.equal(unexposed.humanMinutes.grossSaved, null)
  assert.equal(unknown.pairs, 1)
  const text = run(data, { json: false })
  assert.match(text, /skill:lint.*quality_regression/)
  assert.match(text, /hard.*2 tasks/i)
  assert.match(text, /joint.*1 task/i)
  assert.doesNotMatch(JSON.stringify(report) + text, /m-hidden/)
})

test('分析接口与命令一致，按完整标识区分同条知识的不同版本与未标版本', (t) => {
  const cwd = tempDir(t)
  const target = path.join(cwd, file)
  const first = 'memory:m-order@0123456789ab'
  const second = 'memory:m-order@abcdef012345'
  const skill = 'skill:orders@0123456789ab'
  const data = input(
    { ...pair(1), knowledgeIds: [first] },
    { ...pair(1, {}, { tokens: 500 }), round: 2, knowledgeIds: [first] },
    { ...pair(1), round: 3, knowledgeIds: [second] },
    { ...pair(2), knowledgeIds: ['memory:m-order'] },
    { ...pair(3), knowledgeIds: [skill] },
    { ...pair(4), knowledgeIds: [first, second] },
  )
  fs.writeFileSync(target, JSON.stringify(data))
  const report = analyzeImpact(cwd, file)
  assert.deepEqual(report, sandbox(t)(data))
  const { single, joint } = report.breakdown.byKnowledge
  assert.deepEqual(single.map((group) => group.knowledgeId), ['memory:m-order', first, second, skill])
  assert.equal(single[1].quality.bothPassed, 2)
  assert.equal(single[1].bothPassedTasks, 1)
  assert.equal(single[1].tokens.medianSaved, -25)
  assert.equal(single[1].tokens.consistentSavingsTasks, 0)
  assert.equal(single[2].pairs, 1)
  assert.equal(joint.pairs, 1)
  assert.deepEqual(JSON.parse(fs.readFileSync(target, 'utf8')), data)

  for (const id of ['skill:lint@', 'skill:lint@0123456789AB', 'memory:m@123', 'memory:m@0123456789ab@0123456789ab',
    'memory:sk-private', 'memory:ghp_private', 'memory:m@private']) {
    fs.writeFileSync(target, JSON.stringify(input({ ...pair(1), knowledgeIds: [id] })))
    assert.throws(() => analyzeImpact(cwd, file), (error) => {
      assert.equal(error.code, 2)
      assert.match(error.message, /knowledgeIds/)
      assert.doesNotMatch(error.message, /private/)
      return true
    })
  }
})

test('拒绝轮次冲突、跨轮条件变化及不安全或重复的曝光标识', (t) => {
  const run = sandbox(t)
  const second = { ...pair(1), taskId: ' private-1 ', round: 2 }
  for (const invalid of [
    ...[0, -1, 1.5, '2', null, Number.MAX_SAFE_INTEGER + 1].map((round) => ({ ...second, round })),
    { ...second, round: 1 }, { ...second, difficulty: 'hard' }, { ...second, difficulty: null },
    { ...second, difficulty: 'private' }, { ...second, 'private-extra': 1 },
    ...[{ model: 'private-other' }, { acceptance: 'private-other' }].map((fields) => ({ ...pair(1, fields, fields), round: 2 })),
    ...[null, 'skill:lint', [null], ['memory:'], ['skill:../private'], ['memory:private\ntext'],
      ['private'], ['skill:lint', 'skill:lint']].map((knowledgeIds) => ({ ...second, knowledgeIds })),
  ]) run(input(pair(1), invalid), {}, 2)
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
